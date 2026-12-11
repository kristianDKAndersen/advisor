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
    rex: async (args, { autostart = true } = {}) => {
      const g = autostart || gargs.some((a) => a.startsWith('--autostart')) ? gargs : ['--autostart=false', ...gargs];
      let r;
      try { r = await run(bin, [...g, ...args]); } catch (err) { r = { code: 1, stdout: '', stderr: String(err && err.message) }; }
      const goneOk = r.code === 3 && (args[0] === 'block' || args[0] === 'capture');
      if (r.code !== 0 && !goneOk) log(`Command failed: rex ${args[0] === 'block' ? args.slice(0, 2).join(' ') : args[0]} exit=${r.code}`);
      return r;
    },
  };
}

function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }

// alive | exited | gone | unknown (server unreachable or unparseable).
async function blockState(ctx, blockId) {
  const r = await ctx.rex(['block', 'call', '-b', blockId, 'process', '{}'], { autostart: false });
  if (r.code === 3) return 'gone';
  if (r.code !== 0) return 'unknown';
  const j = parseJson(r.stdout);
  if (!j) return 'unknown';
  return j.last_exit ? 'exited' : 'alive';
}

async function withLock(lockDir, fn) {
  const deadline = Date.now() + 15000;
  let held = false;
  for (;;) {
    try { fs.mkdirSync(lockDir); held = true; break; } catch (err) {
      if (!err || err.code !== 'EEXIST') break;
      try { if (Date.now() - fs.statSync(lockDir).mtimeMs > 30000) { fs.rmdirSync(lockDir); continue; } } catch (_) { /* raced */ }
      if (Date.now() > deadline) break;
      await sleep(100);
    }
  }
  try { return await fn(); } finally {
    if (held) { try { fs.rmdirSync(lockDir); } catch (_) { /* ignore */ } }
  }
}

// One rex session labelled "advisor", created under a mkdir lock; callers use the returned full session_id.
async function ensureSession(ctx, { lockDir, cwd }) {
  const lock = lockDir || path.join(os.tmpdir(), 'advisor-rex-lock');
  return withLock(lock, async () => {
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
  });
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
  rexBin, globalArgs, exec, lockDir, cwd = process.cwd(), envFileWaitMs = 30000, log = defaultLog, handleSigterm = false,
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
  const cleanup = async (sealReason) => {
    finished = true;
    if (blockId) {
      const cap = await ctx.rex(['capture', '-b', blockId, '--trim'], { autostart: false });
      if (cap.code === 0) { try { fs.appendFileSync(logPath, cap.stdout); } catch (_) { /* fail-open */ } }
      await ctx.rex(['block', 'close', blockId], { autostart: false });
    }
    for (const f of [sentinel, sentinelJson, envFile]) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
    if (sealReason) sealOutbox(sealReason);
    clearRunnerRecord(runDir);
  };

  // A timed-out `rex run` may still have created the block: close any block carrying this worker's label.
  async function closeStrayBlocks(sessionId, label) {
    const ls = await ctx.rex(['block', 'ls', '-s', sessionId, '--json'], { autostart: false });
    const j = ls.code === 0 ? parseJson(ls.stdout) : null;
    for (const b of (j && Array.isArray(j.blocks) ? j.blocks : [])) {
      if (b && b.label === label && b.block_id) await ctx.rex(['block', 'close', b.block_id], { autostart: false });
    }
  }

  // SIGTERM (close-worker-tab): bounded close of the block, then drop env file and sentinels. The record stays unless the close returned 0 or 3.
  if (handleSigterm) {
    process.on('SIGTERM', async () => {
      let code = blockId ? null : 0;
      if (blockId) {
        const r = await Promise.race([captureThenClose(ctx, blockId, runDir), sleep(3000).then(() => null)]);
        code = r ? r.code : null;
      }
      for (const f of [sentinel, sentinelJson, envFile]) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
      if (code === 0 || code === 3) clearRunnerRecord(runDir);
      process.exit(0);
    });
  }

  const guard = () => { if (settledReason) throw new Error('settled'); };

  async function provision() {
    fs.readFileSync(promptFile, 'utf8');
    writeBackendMarker(runDir);
    ensureStopHook();
    const sessionId = await ensureSession(ctx, { lockDir, cwd });
    guard();

    const label = `${agent}-${sid}`.slice(0, LABEL_MAX);
    const extra = {
      ADVISOR_WORKER_BACKEND: 'rex', ADVISOR_SID: sid, ADVISOR_REX_BIN: ctx.bin, CLAUDE_I_SENTINEL: sentinel,
    };
    if (ctx.server) extra.ADVISOR_REX_SERVER = ctx.server;
    fs.writeFileSync(envFile, buildEnvFileText(env, extra), { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    const run = await ctx.rex(['run', '-s', sessionId, '--focus=false', '--keep-open', '--shell=none', '--label', label,
      '--cwd', cwd, '--json', '--', '/bin/bash', '-c', BLOCK_SCRIPT, '_', envFile, launchScript]);
    const made = parseJson(run.stdout);
    blockId = made && Array.isArray(made.block_ids) ? made.block_ids[0] : null;
    if (run.code !== 0 || !blockId) {
      await closeStrayBlocks(sessionId, label);
      throw new Error(`rex run failed (exit ${run.code}): ${run.stderr.trim()}`);
    }
    writeRunnerRecord(runDir, {
      pid: process.pid, backend: 'rex', block_id: blockId, session_id: sessionId, window_id: made.window_id || null,
      rex_bin: ctx.bin, rex_server: ctx.server, started_at: startTs,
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
    const result = parseTranscript(payload.transcript_path);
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
  // timeout: a block that is already gone is reported as pane-died.
  const state = blockId ? await blockState(ctx, blockId) : 'gone';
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
  for (const k of REX_STRIP_ENV) delete out[k];
  out.ADVISOR_NO_REAPER = '1';
  return out;
}

async function runLaunchFromMeta({ meta, agent, timeoutMs = 300000, env = process.env, ctx, lockDir, spawner = spawn }) {
  const sessions = meta.sessions || [meta];
  const cx = ctx || makeCtx({ env });
  await ensureSession(cx, { lockDir, cwd: process.cwd() });
  let spawned = 0;
  for (const s of sessions) {
    const runDir = path.dirname(s.launchScript);
    writeBackendMarker(runDir);
    const args = [__filename, '--run', '--sid', s.sid, '--agent', agent, '--launch-script', s.launchScript,
      '--prompt-file', s.promptFile, '--log-file', path.join(runDir, 'claude.log'), '--timeout-ms', String(timeoutMs)];
    const fd = fs.openSync(path.join(runDir, 'rex-runner.log'), 'a');
    try {
      const child = spawner(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: stripEnv(env) });
      child.unref();
      spawned += 1;
    } catch (err) {
      err.spawned = spawned;
      throw err;
    } finally {
      fs.closeSync(fd);
    }
  }
  return sessions.map((s) => s.sid);
}

// Screen + scrollback to claude.log before a close, since a closed block cannot be captured.
async function captureThenClose(ctx, blockId, runDir) {
  const cap = await ctx.rex(['capture', '-b', blockId, '--trim'], { autostart: false });
  if (cap.code === 0) { try { fs.appendFileSync(path.join(runDir, 'claude.log'), cap.stdout); } catch (_) { /* fail-open */ } }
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
        timeoutMs: Number(get('--timeout-ms')) || undefined,
      });
      return 0;
    } catch (err) {
      process.stderr.write(`[rex-runner] exit error: ${err.message}\n`);
      return 1;
    }
  }
  process.stderr.write('usage: rex-runner.js --launch-from-meta --agent A --timeout-ms N [--tui] | --run --sid S --agent A --launch-script P --prompt-file P --log-file P --timeout-ms N\n'
    + '       | --close --sid S | --close-self | --block-state --sid S\n');
  return 2;
}

module.exports = {
  REX_STRIP_ENV, BLOCK_SCRIPT, buildEnvFileText, cliEnv, blockState, ensureSession, spawnHeadlessRex, runLaunchFromMeta, makeCtx,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    process.stderr.write(`[rex-runner] fatal: ${err && err.message}\n`);
    process.exit(1);
  });
}
