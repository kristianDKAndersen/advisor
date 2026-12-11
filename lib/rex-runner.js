'use strict';
// Per-worker supervising process for the rex backend: runs the worker in a keep-open rex block
// through the rex CLI (execFile, argv arrays only), writes runner.json, and supervises until the
// Stop-hook sentinel, block exit or gone, or the hard timeout.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

// lib/tmux-runner.js runs its module-load reapers unless this is set before the require.
if (process.env.ADVISOR_NO_REAPER == null || process.env.ADVISOR_NO_REAPER === '') process.env.ADVISOR_NO_REAPER = '1';

const {
  pollSentinel, ensureStopHook, parseTranscript, writeRunnerRecord, clearRunnerRecord, readOwnerSessionId,
} = require('./tmux-runner');
const { appendSyntheticIfAbsent, syntheticResultBody } = require('./channel');
const workerBackend = require('./worker-backend');

const REX_STRIP_ENV = [
  'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDECODE', 'SSE_PORT', 'CHILD_SESSION', 'ENTRYPOINT', 'REX_BLOCK', 'REX_SESSION', 'REX_SERVER', 'TMUX', 'TMUX_PANE',
];
const ENV_SKIP = new Set(['_', 'BASHOPTS', 'SHELLOPTS', 'UID', 'EUID', 'PPID']);
const SESSION_LABEL = 'advisor';
const LABEL_MAX = 80;
const POLL_INTERVAL_MS = 200;
const RECONCILE_INTERVAL_MS = 1000;
// Runs inside the block: keep only the four REX_* vars rex itself sets (the server env also leaks REX_*), source then delete the env file, exec the launch script.
const BLOCK_SCRIPT = 'a=(); for n in $(compgen -e); do case $n in REX_BLOCK|REX_SESSION|REX_SERVER|REX_BIN_DIR) a+=("$n=${!n}");; esac; done; '
  + 'exec /usr/bin/env -i "${a[@]}" /bin/bash -c \'. "$1" || exit 97; /bin/rm -f "$1"; shift; exec /bin/bash "$@"\' _ "$1" "$2"';

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultLog = (line) => process.stderr.write(line + '\n');

// A rex call may autostart the server, which every block then inherits: never hand it the claude-in-claude vars.
const CLAUDE_ENV = REX_STRIP_ENV.filter((k) => !k.startsWith('REX_') && !k.startsWith('TMUX'));
function cliEnv(env = process.env) {
  const out = { ...env };
  for (const k of CLAUDE_ENV) delete out[k];
  return out;
}

function defaultExec(bin, argv, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, argv, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, env: cliEnv() }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// ctx.rex(args) runs `rex <global args> <args>` and resolves {code, stdout, stderr}; it never rejects.
// A non-zero exit logs "Command failed: rex <cmd> exit=<n>" (what failure-classifier matches); exit 3 from block/capture means gone.
// { autostart: false } keeps a down server at exit 4 instead of starting an empty one.
// { probe: true } logs "[rex-runner] probe failed: ..." instead, which the classifier does not read as an infra race.
// { timeout: '2s' } adds rex's global --timeout, so a slow server cannot hold a lock for the 10s default.
function makeCtx({ env = process.env, rexBin, globalArgs, exec, log = () => {} } = {}) {
  const bin = rexBin || workerBackend.resolveRexBin(env);
  if (!bin) throw new Error('rex binary not found');
  const gargs = globalArgs || workerBackend.rexGlobalArgs(env);
  const run = exec || defaultExec;
  const si = gargs.indexOf('-S');
  return {
    bin,
    globalArgs: gargs,
    server: si >= 0 ? gargs[si + 1] || null : null,
    rex: async (args, { autostart = true, probe = false, timeout = null } = {}) => {
      const g = autostart || gargs.some((a) => a.startsWith('--autostart')) ? gargs : ['--autostart=false', ...gargs];
      let r;
      try { r = await run(bin, [...g, ...(timeout ? ['--timeout', timeout] : []), ...args]); } catch (err) { r = { code: 1, stdout: '', stderr: String(err && err.message) }; }
      const goneOk = r.code === 3 && (args[0] === 'block' || args[0] === 'capture');
      if (r.code !== 0 && !goneOk) {
        const cmd = args[0] === 'block' ? args.slice(0, 2).join(' ') : args[0];
        log(probe ? `[rex-runner] probe failed: rex ${cmd} exit=${r.code}` : `Command failed: rex ${cmd} exit=${r.code}`);
      }
      return r;
    },
  };
}

function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }

// alive | exited | gone | unknown (server unreachable or unparseable).
async function blockState(ctx, blockId, { timeout = null } = {}) {
  const r = await ctx.rex(['block', 'call', '-b', blockId, 'process', '{}'], { autostart: false, probe: true, timeout });
  if (r.code === 3) return 'gone';
  if (r.code !== 0) return 'unknown';
  const j = parseJson(r.stdout);
  if (!j) return 'unknown';
  return j.last_exit ? 'exited' : 'alive';
}

// Lock protocol v2 shared with bin/advisor-schedule (both must match): pid file, stale break only under the L.break mutex, fail at the deadline.
function lockIsStale(lockDir) {
  let pid = NaN;
  try { pid = parseInt(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8'), 10); } catch (_) { /* no pid file */ }
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); return false; } catch (err) { return !!err && err.code === 'ESRCH'; }
  }
  try { return Date.now() - fs.statSync(lockDir).mtimeMs > 30000; } catch (_) { return false; }
}

// Only the holder of the L.break mutex may break a lock, and it re-checks staleness first, so a fresh live lock is never moved aside.
function breakStaleLock(lockDir) {
  const brk = `${lockDir}.break`;
  try { fs.mkdirSync(brk); } catch (err) {
    if (err && err.code === 'EEXIST') { try { if (Date.now() - fs.statSync(brk).mtimeMs > 10000) fs.rmdirSync(brk); } catch (_) { /* dead breaker already swept */ } }
    return;
  }
  try {
    if (lockIsStale(lockDir)) {
      const aside = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      fs.renameSync(lockDir, aside);
      fs.rmSync(aside, { recursive: true, force: true });
    }
  } catch (_) { /* cannot break: the caller waits and retries until its deadline */ } finally {
    try { fs.rmdirSync(brk); } catch (_) { /* ignore */ }
  }
}

async function withLock(lockDir, fn, timeoutMs = 15000) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { fs.mkdirSync(lockDir); break; } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (lockIsStale(lockDir)) breakStaleLock(lockDir);
      if (Date.now() > deadline) throw Object.assign(new Error('rex session lock busy'), { code: 'ELOCKBUSY' });
      await sleep(100);
    }
  }
  const pidFile = path.join(lockDir, 'pid');
  try { fs.writeFileSync(pidFile, String(process.pid)); } catch (err) {
    try { fs.rmdirSync(lockDir); } catch (_) { /* ignore */ }
    throw err;
  }
  try { return await fn(); } finally {
    try { if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) { fs.unlinkSync(pidFile); fs.rmdirSync(lockDir); } } catch (_) { /* ignore */ }
  }
}

// One rex session labelled "advisor", created under a mkdir lock; callers use the returned full session_id.
const sessionLockDir = (lockDir) => lockDir || process.env.ADVISOR_REX_LOCK_DIR || path.join(process.env.HOME || os.homedir(), '.advisor', 'advisor-rex-lock');

async function ensureSession(ctx, { lockDir, cwd, lockTimeoutMs }) {
  return withLock(sessionLockDir(lockDir), async () => {
    const ls = await ctx.rex(['ls', '--json']);
    if (ls.code !== 0) throw new Error(`rex ls failed (exit ${ls.code}): ${ls.stderr.trim()}`);
    const j = parseJson(ls.stdout);
    const list = Array.isArray(j) ? j : ((j && j.sessions) || []);
    const hit = list.find((s) => s && s.label === SESSION_LABEL && s.session_id);
    if (hit) return hit.session_id;
    const made = await ctx.rex(['new', SESSION_LABEL, '--json', '--cwd', cwd]);
    const created = parseJson(made.stdout);
    if (made.code !== 0 || !created || !created.session_id) throw new Error(`rex new failed (exit ${made.code}): ${made.stderr.trim()}`);
    return created.session_id;
  }, lockTimeoutMs);
}

// MULTIPLEX tiling: newest live worker block whose window holds <4 worker blocks; the split alternates right/below.
// Every labelled block except sched-* and the default "shell" block is a tile; runs under the session lock, so probes are capped and bounded.
const isWorkerTile = (b) => typeof b.label === 'string' && b.label !== '' && b.label !== 'shell' && !b.label.startsWith('sched-');
const MAX_TILES = 4;
const MAX_PROBES = 2;
const PROBE_TIMEOUT = '2s';
async function pickAnchor(ctx, sessionId) {
  const ls = await ctx.rex(['block', 'ls', '-s', sessionId, '--json'], { autostart: false, probe: true, timeout: PROBE_TIMEOUT });
  const j = ls.code === 0 ? parseJson(ls.stdout) : null;
  const workers = (j && Array.isArray(j.blocks) ? j.blocks : []).filter((b) => b && b.block_id && b.window_id && isWorkerTile(b));
  const count = {};
  for (const b of workers) count[b.window_id] = (count[b.window_id] || 0) + 1;
  let probes = 0;
  for (let i = workers.length - 1; i >= 0; i--) {
    const b = workers[i];
    if (count[b.window_id] >= MAX_TILES) continue;
    if (probes >= MAX_PROBES) break;
    probes += 1;
    if ((await blockState(ctx, b.block_id, { timeout: PROBE_TIMEOUT })) !== 'alive') continue;
    return { blockId: b.block_id, windowId: b.window_id, direction: count[b.window_id] % 2 ? 'right' : 'below' };
  }
  return null;
}

function writeBackendMarker(runDir) {
  fs.writeFileSync(path.join(runDir, 'backend'), 'rex\n');
}

function buildEnvFileText(env, extra) {
  const out = { ...env };
  for (const k of REX_STRIP_ENV) delete out[k];
  Object.assign(out, extra);
  return Object.entries(out)
    .filter(([k, v]) => v != null && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !ENV_SKIP.has(k))
    .map(([k, v]) => `export ${k}=${shq(v)}\n`).join('');
}

// Returns the body of the first 'result' line in the outbox, or null when there is none.
function readOutboxResult(outboxPath) {
  let raw;
  try { raw = fs.readFileSync(outboxPath, 'utf8'); } catch (_) { return null; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg && msg.type === 'result') return typeof msg.body === 'string' ? msg.body : JSON.stringify(msg.body === undefined ? '' : msg.body);
    } catch (_) { /* skip malformed line */ }
  }
  return null;
}

async function spawnHeadlessRex({
  sid, agent, launchScript, promptFile, logFile, timeoutMs = 300000, env = process.env,
  rexBin, globalArgs, exec, lockDir, cwd = process.cwd(), envFileWaitMs = 30000, launchWaitMs = 10000, log = defaultLog, handleSigterm = false,
  sessionId: givenSessionId = null, placeLockMs = 3000,
}) {
  const startTs = Date.now();
  const runDir = path.dirname(launchScript);
  const outboxPath = path.join(runDir, 'channel', 'outbox.jsonl');
  const logPath = logFile || path.join(runDir, 'claude.log');
  const sentinel = path.join(os.tmpdir(), `claude-i-${crypto.randomBytes(8).toString('hex')}.done`);
  const sentinelJson = sentinel + '.json';
  const envFile = path.join(runDir, `rex-env-${crypto.randomBytes(6).toString('hex')}`);
  const ctx = makeCtx({ env, rexBin, globalArgs, exec, log });
  let blockId = null;
  const label = `${agent}-${sid}`.slice(0, LABEL_MAX);
  let sessionId = givenSessionId;
  let launching = null; // the in-flight ensureSession or `rex run`, so teardown can wait for a block that is still being created
  let terminating = false;
  let gaveUp = false; // teardown stopped waiting for `launching`: a block created after that is closed on arrival
  let cleaning = null;
  const waitForLaunch = async () => {
    await Promise.race([launching.catch(() => {}), sleep(launchWaitMs)]);
    if (!blockId) gaveUp = true;
  };

  const sealOutbox = (reason) => {
    try {
      appendSyntheticIfAbsent(outboxPath, {
        type: 'result',
        body: syntheticResultBody(sid, `worker exited without result (exit_code=unknown); reason=${reason}`),
        from: 'wrapper',
      });
    } catch (_) { /* fail-open */ }
  };
  const endedLine = (reason) => `[rex-runner] worker ended reason=${reason} sid=${sid} block=${blockId}`;
  const failure = (reason) => new Error(reason === 'timeout'
    ? `spawnHeadless timed out after ${Date.now() - startTs}ms (sid=${sid}, block=${blockId}, reason=${reason})`
    : endedLine(reason));

  let finished = false;
  let reconciling = false;
  let settledReason = null;
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  const finish = (reason) => { if (!settledReason) { settledReason = reason; settle(reason); } };

  async function reconcile() {
    if (finished || settledReason || reconciling || !blockId) return;
    reconciling = true;
    try {
      const state = await blockState(ctx, blockId);
      // A sentinel already on disk wins: the Stop hook fires before claude exits.
      if ((state === 'gone' || state === 'exited') && !fs.existsSync(sentinel)) {
        const has = readOutboxResult(outboxPath) !== null;
        log(`[rex-runner] block_${state} sid=${sid} block=${blockId} result_in_outbox=${has}`);
        finish(has ? 'exited-with-result' : 'pane-died');
      }
    } finally {
      reconciling = false;
    }
  }

  // Seals the outbox (when sealReason is given) before the record goes, so a probe never sees "no record, no result".
  const cleanup = (sealReason) => {
    finished = true;
    cleaning = (async () => {
      if (blockId) await captureThenClose(ctx, blockId, runDir, logPath);
      for (const f of [sentinel, sentinelJson, envFile]) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
      if (sealReason) sealOutbox(sealReason);
      clearRunnerRecord(runDir);
    })();
    return cleaning;
  };

  // A timed-out `rex run` may still have created the block: close any block carrying this worker's label.
  async function closeStrayBlocks(sessionId, label) {
    const ls = await ctx.rex(['block', 'ls', '-s', sessionId, '--json'], { autostart: false, probe: true });
    const j = ls.code === 0 ? parseJson(ls.stdout) : null;
    for (const b of (j && Array.isArray(j.blocks) ? j.blocks : [])) {
      if (b && b.label === label && b.block_id) await ctx.rex(['block', 'close', b.block_id], { autostart: false });
    }
  }

  // SIGTERM (close-worker-tab): bounded close of the block, then drop env file and sentinels. The record stays unless the close returned 0 or 3.
  if (handleSigterm) {
    process.on('SIGTERM', async () => {
      terminating = true;
      if (cleaning) { // a cleanup is already capturing/sealing: let it finish (bounded) instead of exiting before the seal
        await Promise.race([cleaning.catch(() => {}), sleep(3000)]);
        process.exit(0);
      }
      if (!blockId && launching) await waitForLaunch();
      let code = 0;
      if (blockId) {
        const r = await Promise.race([captureThenClose(ctx, blockId, runDir), sleep(3000).then(() => null)]);
        code = r ? r.code : null;
      } else if (sessionId) {
        await Promise.race([closeStrayBlocks(sessionId, label), sleep(3000)]);
      }
      for (const f of [sentinel, sentinelJson, envFile]) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
      if (code === 0 || code === 3) clearRunnerRecord(runDir);
      process.exit(0);
    });
  }

  const guard = () => { if (settledReason || terminating) throw new Error('settled'); };

  async function provision() {
    fs.readFileSync(promptFile, 'utf8');
    for (const f of ['rex-captured', 'rex-captured.done']) { try { fs.unlinkSync(path.join(runDir, f)); } catch (_) { /* none yet */ } }
    writeBackendMarker(runDir);
    ensureStopHook();
    launching = sessionId ? Promise.resolve(sessionId) : ensureSession(ctx, { lockDir, cwd, lockTimeoutMs: 30000 }).then((id) => { sessionId = id; return id; });
    await launching;
    guard();

    const extra = {
      ADVISOR_WORKER_BACKEND: 'rex', ADVISOR_SID: sid, ADVISOR_REX_BIN: ctx.bin, CLAUDE_I_SENTINEL: sentinel,
    };
    if (ctx.server) extra.ADVISOR_REX_SERVER = ctx.server;
    fs.writeFileSync(envFile, buildEnvFileText(env, extra), { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    const runArgs = (a) => ['run', '-s', sessionId, ...(a ? ['--split', a.direction, '-b', a.blockId, '--ratio', '50'] : []),
      '--focus=false', '--keep-open', '--shell=none', '--label', label,
      '--cwd', cwd, '--json', '--', '/bin/bash', '-c', BLOCK_SCRIPT, '_', envFile, launchScript];
    const multiplex = env.ADVISOR_TMUX_MULTIPLEX === '1';
    // An anchored first run is a probe (exit 3 = anchor vanished, retried plain); only the run that decides the outcome logs "Command failed".
    const placeAndRun = async () => {
      let anchor = multiplex ? await pickAnchor(ctx, sessionId) : null;
      let r = await ctx.rex(runArgs(anchor), { probe: !!anchor });
      if (anchor && r.code === 3) { anchor = null; r = await ctx.rex(runArgs(null)); }
      else if (anchor && r.code !== 0) log(`Command failed: rex run exit=${r.code}`);
      return { r, anchor };
    };
    // Short lock deadline: when the lock is busy, one unanchored window beats failing the worker.
    const lockedPlaceAndRun = async () => {
      try { return await withLock(sessionLockDir(lockDir), placeAndRun, placeLockMs); } catch (err) {
        if (!err || err.code !== 'ELOCKBUSY') throw err;
        return { r: await ctx.rex(runArgs(null)), anchor: null };
      }
    };
    launching = (multiplex ? lockedPlaceAndRun() : placeAndRun()).then(({ r, anchor }) => {
      const m = parseJson(r.stdout);
      blockId = m && Array.isArray(m.block_ids) ? m.block_ids[0] : null;
      if (m && anchor && !m.window_id) m.window_id = anchor.windowId;
      if (gaveUp && blockId) ctx.rex(['block', 'close', blockId], { autostart: false });
      return { run: r, made: m };
    });
    const { run, made } = await launching;
    guard();
    if (run.code !== 0 || !blockId) {
      await closeStrayBlocks(sessionId, label);
      throw new Error(`rex run failed (exit ${run.code}): ${run.stderr.trim()}`);
    }
    writeRunnerRecord(runDir, {
      pid: process.pid, backend: 'rex', block_id: blockId, session_id: sessionId, window_id: made.window_id || null,
      rex_bin: ctx.bin, rex_server: ctx.server || env.REX_SERVER || null, started_at: startTs,
    });
    log(`[rex-runner] spawn sid=${sid} session=${sessionId} block=${blockId} label=${label}`);

    // The block deletes the env file once sourced; force it if the block never got there.
    const envDeadline = Date.now() + envFileWaitMs;
    while (fs.existsSync(envFile) && Date.now() < envDeadline) { guard(); await sleep(50); }
    if (fs.existsSync(envFile)) {
      log(`[rex-runner] env file not consumed by block, removing sid=${sid}`);
      try { fs.unlinkSync(envFile); } catch (_) { /* ignore */ }
      throw new Error(`env file not consumed by block within ${envFileWaitMs}ms (sid=${sid}, block=${blockId})`);
    }

    const remaining = Math.max(0, timeoutMs - (Date.now() - startTs));
    const checkAlive = () => {
      if (finished || settledReason) throw new Error('done');
      reconcile();
    };
    const done = await pollSentinel(sentinel, remaining, POLL_INTERVAL_MS, runDir, checkAlive, RECONCILE_INTERVAL_MS, readOwnerSessionId(runDir));
    return done ? 'sentinel' : 'timeout';
  }

  const timer = setTimeout(() => finish('timeout'), timeoutMs);
  let reason;
  try {
    reason = await Promise.race([
      settled,
      provision().catch((err) => { if (err && err.message === 'settled') return settled; throw err; }),
    ]);
  } catch (err) {
    clearTimeout(timer);
    log(endedLine('unexpected'));
    await cleanup('unexpected');
    throw err;
  }
  clearTimeout(timer);

  if (reason === 'sentinel') {
    let payload;
    try { payload = JSON.parse(fs.readFileSync(sentinelJson, 'utf8')); } catch (err) {
      log(endedLine('stop-hook-but-no-result'));
      await cleanup('stop-hook-but-no-result');
      throw new Error(`Failed to parse Stop hook payload: ${err.message}`);
    }
    if (!payload.transcript_path) {
      log(endedLine('stop-hook-but-no-result'));
      await cleanup('stop-hook-but-no-result');
      throw new Error('Stop hook payload missing transcript_path');
    }
    let result;
    try { result = parseTranscript(payload.transcript_path); } catch (err) {
      log(endedLine('stop-hook-but-no-result'));
      await cleanup('stop-hook-but-no-result');
      throw err;
    }
    await cleanup('no-op-success');
    return result;
  }
  if (reason === 'exited-with-result') {
    await cleanup();
    return readOutboxResult(outboxPath);
  }
  if (reason === 'pane-died') {
    await cleanup(reason);
    const err = failure(reason);
    log(err.message);
    throw err;
  }
  // timeout: wait for a still-pending `rex run`; a block that is gone is pane-died, no block at all stays timeout.
  if (!blockId && launching) await waitForLaunch();
  if (!blockId && sessionId) await closeStrayBlocks(sessionId, label);
  const state = blockId ? await blockState(ctx, blockId) : null;
  const stopReason = state === 'gone' ? 'pane-died' : 'timeout';
  await cleanup(stopReason);
  const err = failure(stopReason);
  if (stopReason === 'timeout') log(endedLine(stopReason));
  log(err.message);
  throw err;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function runsRoot(env) {
  return (env && env.ADVISOR_RUNS_ROOT) || path.join(os.homedir(), '.advisor', 'runs');
}

function stripEnv(env) {
  const out = { ...env };
  for (const k of REX_STRIP_ENV) if (k !== 'REX_SERVER') delete out[k]; // the rex CLI reads REX_SERVER; the worker env file still drops it
  out.ADVISOR_NO_REAPER = '1';
  return out;
}

async function runLaunchFromMeta({ meta, agent, timeoutMs = 300000, env = process.env, ctx, lockDir, spawner = spawn }) {
  const sessions = meta.sessions || [meta];
  const cx = ctx || makeCtx({ env });
  const sessionId = await ensureSession(cx, { lockDir, cwd: process.cwd() });
  let spawned = 0;
  for (const s of sessions) {
    // Everything per session sits in one try so any throw reports how many workers already run; the marker follows a successful spawn.
    try {
      const runDir = path.dirname(s.launchScript);
      const args = [__filename, '--run', '--sid', s.sid, '--agent', agent, '--launch-script', s.launchScript,
        '--prompt-file', s.promptFile, '--log-file', path.join(runDir, 'claude.log'), '--timeout-ms', String(timeoutMs), '--session-id', sessionId];
      const fd = fs.openSync(path.join(runDir, 'rex-runner.log'), 'a');
      try {
        const child = spawner(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: stripEnv(env) });
        spawned += 1;
        child.unref();
      } finally {
        fs.closeSync(fd);
      }
      writeBackendMarker(runDir);
    } catch (err) {
      err.spawned = spawned;
      throw err;
    }
  }
  return sessions.map((s) => s.sid);
}

// Screen + scrollback to the log before a close, since a closed block cannot be captured.
// Single-shot per run: the first end path to create rex-captured (wx) appends, then writes rex-captured.done;
// a racing end path waits up to 3s for .done before it closes, so it cannot pre-empt the winner's capture.
async function captureThenClose(ctx, blockId, runDir, logPath = path.join(runDir, 'claude.log')) {
  const marker = path.join(runDir, 'rex-captured');
  let first = true;
  try { fs.closeSync(fs.openSync(marker, 'wx')); } catch (err) { if (err && err.code === 'EEXIST') first = false; }
  if (first) {
    try {
      const cap = await ctx.rex(['capture', '-b', blockId, '--trim'], { autostart: false });
      if (cap.code === 0) { try { fs.appendFileSync(logPath, cap.stdout); } catch (_) { /* fail-open */ } }
    } finally {
      try { fs.closeSync(fs.openSync(`${marker}.done`, 'w')); } catch (_) { /* fail-open */ }
    }
  } else {
    for (let i = 0; i < 60 && !fs.existsSync(`${marker}.done`); i++) await sleep(50);
  }
  return ctx.rex(['block', 'close', blockId], { autostart: false });
}

function readRecord(runDir) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir, 'runner.json'), 'utf8')); } catch (_) { return null; }
}

// Context from runner.json (the bin and server the worker was started with), else the environment.
function ctxFromRecord(rec, env) {
  if (rec && rec.rex_bin) {
    return makeCtx({ env, rexBin: rec.rex_bin, globalArgs: rec.rex_server ? ['--autostart=false', '-S', rec.rex_server] : [] });
  }
  return makeCtx({ env });
}

async function main(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
  const has = (flag) => argv.includes(flag);
  const sid = get('--sid');
  const sidBad = sid !== null && (sid === '' || sid === '.' || sid === '..' || path.basename(sid) !== sid);
  const runDir = sid && !sidBad ? path.join(runsRoot(process.env), sid) : null;
  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  if (has('--launch-from-meta')) {
    try {
      const meta = JSON.parse(fs.readFileSync(0, 'utf8'));
      await runLaunchFromMeta({ meta, agent: get('--agent'), timeoutMs: Number(get('--timeout-ms')) || undefined });
      return 0;
    } catch (err) {
      process.stderr.write(`[rex-runner] launch failed: ${err.message}\n`);
      // 3 = nothing spawned, so summon may fall back to tmux; 1 = some workers already run.
      return err && err.spawned > 0 ? 1 : 3;
    }
  }
  if (has('--close-self')) {
    const block = process.env.REX_BLOCK;
    const selfDir = process.env.ADVISOR_SID ? path.join(runsRoot(process.env), path.basename(process.env.ADVISOR_SID)) : null;
    const rec = selfDir ? readRecord(selfDir) : null;
    if (!block || !rec || rec.block_id !== block) { out({ closed: false, reason: 'not-own-block' }); return 0; }
    try {
      const r = await captureThenClose(ctxFromRecord(rec, process.env), block, selfDir);
      out({ closed: r.code === 0, block_id: block });
    } catch (err) {
      out({ closed: false, reason: 'error' });
    }
    return 0;
  }
  if (sidBad) {
    if (has('--block-state')) { process.stdout.write('unknown\n'); return 0; }
    if (has('--close')) { out({ closed: false, reason: 'invalid-sid' }); return 0; }
    process.stderr.write('[rex-runner] invalid --sid\n');
    return 2;
  }
  if (has('--close')) {
    const rec = sid ? readRecord(runDir) : null;
    if (!rec || !rec.block_id) { out({ closed: false, reason: 'no-record' }); return 0; }
    try {
      const r = await captureThenClose(ctxFromRecord(rec, process.env), rec.block_id, runDir);
      out({ closed: r.code === 0, gone: r.code === 3, block_id: rec.block_id });
    } catch (err) {
      out({ closed: false, reason: 'error' });
    }
    return 0;
  }
  if (has('--block-state')) {
    const rec = sid ? readRecord(runDir) : null;
    let state = 'unknown';
    if (rec && rec.block_id) {
      try { state = await blockState(ctxFromRecord(rec, process.env), rec.block_id); } catch (_) { /* unknown */ }
    }
    process.stdout.write(state + '\n');
    return 0;
  }
  if (has('--run')) {
    const launchScript = get('--launch-script');
    const promptFile = get('--prompt-file');
    if (!sid || !launchScript || !promptFile) {
      process.stderr.write('[rex-runner] --run requires --sid --launch-script --prompt-file\n');
      return 2;
    }
    try {
      await spawnHeadlessRex({
        sid, agent: get('--agent') || 'worker', launchScript, promptFile, logFile: get('--log-file') || undefined, handleSigterm: true,
        timeoutMs: Number(get('--timeout-ms')) || undefined, sessionId: get('--session-id') || undefined,
      });
      return 0;
    } catch (err) {
      process.stderr.write(`[rex-runner] exit error: ${err.message}\n`);
      return 1;
    }
  }
  process.stderr.write('usage: rex-runner.js --launch-from-meta --agent A --timeout-ms N | --run --sid S --agent A --launch-script P --prompt-file P --log-file P --timeout-ms N [--session-id S]\n'
    + '       | --close --sid S | --close-self | --block-state --sid S\n');
  return 2;
}

module.exports = {
  REX_STRIP_ENV, BLOCK_SCRIPT, buildEnvFileText, cliEnv, blockState, ensureSession, spawnHeadlessRex, runLaunchFromMeta, makeCtx, captureThenClose,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    process.stderr.write(`[rex-runner] fatal: ${err && err.message}\n`);
    process.exit(1);
  });
}
