import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { createRequire } from 'node:module';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const R = () => require('../lib/rex-runner.js');

const STRIP = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDECODE', 'SSE_PORT', 'CHILD_SESSION', 'ENTRYPOINT', 'REX_BLOCK', 'REX_SESSION', 'REX_SERVER', 'TMUX', 'TMUX_PANE'];
const REX_APP_BIN = '/Applications/Rex Beta.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';

let tmp;
let savedHome;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rx-test-'));
  savedHome = process.env.HOME;
  process.env.HOME = path.join(tmp, 'home'); // ensureStopHook writes under HOME
});
afterAll(() => {
  process.env.HOME = savedHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function mkRun() {
  const runDir = path.join(tmp, 'runs', `sid-${++n}`);
  fs.mkdirSync(path.join(runDir, 'channel'), { recursive: true });
  const outbox = path.join(runDir, 'channel', 'outbox.jsonl');
  fs.writeFileSync(outbox, '');
  fs.writeFileSync(path.join(runDir, 'launch.sh'), '#!/bin/bash\n');
  fs.writeFileSync(path.join(runDir, 'prompt.txt'), 'do the thing');
  return { sid: path.basename(runDir), runDir, outbox, launchScript: path.join(runDir, 'launch.sh'), promptFile: path.join(runDir, 'prompt.txt'), logFile: path.join(runDir, 'claude.log') };
}
const outboxLines = (run) => fs.readFileSync(run.outbox, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const lastResult = (run) => {
  const m = outboxLines(run).filter((x) => x.type === 'result').pop();
  return { ...m, body: typeof m.body === 'string' ? m.body : JSON.stringify(m.body) };
};

const SECRET = 'sekrit-value-xyz';
function testEnv() {
  const env = { PATH: '/usr/bin:/bin', KEEP_ME: SECRET };
  for (const k of STRIP) env[k] = `strip-${k}`;
  return env;
}

// Fake rex exec: `state` drives block-call/process; `onRun` sees the env file the runner wrote.
// `consume` simulates the block sourcing and deleting the env file; `runFail` makes `rex run` exit non-zero.
function makeFake({ state = 'alive', onRun, consume = true, runFail = false, blocks = [], runDelayMs = 0, onCapture, states = {} } = {}) {
  const f = { calls: [], noStart: [], closedIds: [], state, states, envText: null, envMode: null, runArgv: null, runArgvs: [], timeouts: [] };
  f.exec = async (bin, rawArgv) => {
    let argv = rawArgv;
    if (argv[0] === '--autostart=false') { argv = argv.slice(1); f.noStart.push(argv[0]); }
    if (argv[0] === '--timeout') { f.timeouts.push(`${argv[2]} ${argv[3]} ${argv[1]}`); argv = argv.slice(2); }
    const sv = rawArgv.indexOf('-S');
    if (sv >= 0 && /^unix:(?!\/\/)/.test(rawArgv[sv + 1] || '')) return { code: 2, stdout: '', stderr: 'invalid server' };
    f.calls.push(argv);
    switch (argv[0]) {
      case 'ls': return { code: 0, stdout: '[]', stderr: '' };
      case 'new': return { code: 0, stdout: JSON.stringify({ session_id: 'session:s1' }), stderr: '' };
      case 'run': {
        f.runArgv = argv;
        f.runArgvs.push(argv);
        if (argv.includes('--split') && !blocks.some((b) => b.block_id === argv[argv.indexOf('-b') + 1])) return { code: 3, stdout: '', stderr: 'block target not found' };
        const envFile = argv[argv.indexOf('_') + 1];
        f.envText = fs.readFileSync(envFile, 'utf8');
        f.envMode = fs.statSync(envFile).mode & 0o777;
        f.envFile = envFile;
        if (onRun) onRun(f);
        if (consume) setTimeout(() => { try { fs.unlinkSync(envFile); } catch (_) { /* gone */ } }, 5);
        if (runDelayMs) await new Promise((r) => setTimeout(r, runDelayMs));
        if (runFail) return { code: 1, stdout: '', stderr: 'rex: request timed out' };
        return { code: 0, stdout: JSON.stringify({ window_id: 'window:w1', block_ids: ['block:b1'], revision: 1 }), stderr: '' };
      }
      case 'block':
        if (argv[1] === 'ls') {
          if (!argv.includes('-s')) return { code: 2, stdout: '', stderr: 'rex block ls --json requires one session. Pass -s SESSION' };
          return { code: 0, stdout: JSON.stringify({ blocks }), stderr: '' };
        }
        if (argv[1] === 'close') { f.closed = true; f.closedIds.push(argv[2]); f.state = 'gone'; return { code: 0, stdout: '', stderr: '' }; }
        { const st = f.states[argv[3]] || f.state;
          if (st === 'gone') return { code: 3, stdout: '', stderr: 'not found' };
          return { code: 0, stdout: st === 'exited' ? '{"last_exit":{"exit_code":0}}' : '{"last_exit":null}', stderr: '' }; }
      case 'capture':
        { const res = f.state === 'gone' ? { code: 3, stdout: '', stderr: 'not found' } : { code: 0, stdout: 'SCREEN-TEXT\n', stderr: '' };
          if (onCapture) onCapture(f);
          return res; }
      default: return { code: 1, stdout: '', stderr: 'unexpected ' + argv[0] };
    }
  };
  return f;
}

function runWith(run, fake, extra = {}) {
  const logs = [];
  const p = R().spawnHeadlessRex({
    sid: run.sid, agent: 'coder', launchScript: run.launchScript, promptFile: run.promptFile, logFile: run.logFile,
    timeoutMs: 5000, env: testEnv(), rexBin: '/fake/rex', globalArgs: [], exec: fake.exec,
    lockDir: path.join(tmp, `lock-${run.sid}`), cwd: tmp, envFileWaitMs: 30, log: (l) => logs.push(l), ...extra,
  });
  return { p, logs };
}
const idx = (fake, ...head) => fake.calls.findIndex((c) => head.every((h, i) => c[i] === h));

describe('rex-runner unit (fake rex exec)', () => {
  test('sentinel success: result from transcript, env file scrubbed 0600 and deleted, capture then close', async () => {
    const run = mkRun();
    const fake = makeFake({
      onRun: (f) => {
        const sentinel = /CLAUDE_I_SENTINEL='([^']+)'/.exec(f.envText)[1];
        const tpath = path.join(run.runDir, 'transcript.jsonl');
        fs.writeFileSync(tpath, JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'all done' }] } }) + '\n');
        setTimeout(() => {
          fs.writeFileSync(sentinel + '.json', JSON.stringify({ transcript_path: tpath }));
          fs.writeFileSync(sentinel, '');
        }, 300);
      },
    });
    const { p } = runWith(run, fake);
    const result = await p;
    expect(result).toContain('all done');
    for (const k of STRIP) expect(fake.envText).not.toContain(`export ${k}=`);
    expect(fake.envText).toContain(`export KEEP_ME='${SECRET}'`);
    for (const k of ['ADVISOR_WORKER_BACKEND', 'ADVISOR_SID', 'ADVISOR_REX_BIN', 'CLAUDE_I_SENTINEL']) expect(fake.envText).toContain(`export ${k}=`);
    expect(fake.envMode).toBe(0o600);
    expect(fs.existsSync(fake.envFile)).toBe(false);
    expect(fake.runArgv.join('\n')).not.toContain(SECRET);
    for (const flag of ['--keep-open', '--shell=none', '--json']) expect(fake.runArgv).toContain(flag);
    expect(fake.runArgv).toContain('coder-' + run.sid);
    expect(fake.runArgv.slice(fake.runArgv.indexOf('-s'), fake.runArgv.indexOf('-s') + 2)).toEqual(['-s', 'session:s1']);
    expect(idx(fake, 'capture', '-b', 'block:b1')).toBeGreaterThan(-1);
    expect(idx(fake, 'block', 'close', 'block:b1')).toBeGreaterThan(idx(fake, 'capture'));
    expect(fs.readFileSync(run.logFile, 'utf8')).toContain('SCREEN-TEXT');
    expect(fs.readFileSync(path.join(run.runDir, 'backend'), 'utf8')).toBe('rex\n');
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
    expect(lastResult(run).body).toContain('no-op-success');
  });

  test('exited with a result in the outbox returns that result', async () => {
    const run = mkRun();
    const fake = makeFake({
      state: 'exited',
      onRun: () => fs.appendFileSync(run.outbox, JSON.stringify({ type: 'result', body: 'from-outbox', from: 'worker' }) + '\n'),
    });
    expect(await runWith(run, fake).p).toBe('from-outbox');
    expect(fake.closed).toBe(true);
    expect(outboxLines(run).filter((m) => m.type === 'result')).toHaveLength(1);
  });

  test('block gone without a result: pane-died, synthetic result sealed', async () => {
    const run = mkRun();
    const fake = makeFake({ onRun: (f) => { f.state = 'gone'; } });
    const { p, logs } = runWith(run, fake);
    await expect(p).rejects.toThrow(/reason=pane-died/);
    expect(lastResult(run).body).toContain('reason=pane-died');
    expect(logs.join('\n')).toContain('[rex-runner]');
  });

  test('timeout: block closed, synthetic result sealed, timeout line logged', async () => {
    const run = mkRun();
    const fake = makeFake();
    const { p, logs } = runWith(run, fake, { timeoutMs: 600 });
    await expect(p).rejects.toThrow(/timed out after/);
    expect(fake.closed).toBe(true);
    expect(lastResult(run).body).toContain('reason=timeout');
    expect(logs).toContain(`[rex-runner] worker ended reason=timeout sid=${run.sid} block=block:b1`);
    expect(fs.existsSync(fake.envFile)).toBe(false);
  });

  test('M2: env file never consumed by the block: block closed, reason=unexpected sealed', async () => {
    const run = mkRun();
    const fake = makeFake({ consume: false });
    const { p, logs } = runWith(run, fake);
    await expect(p).rejects.toThrow(/reason=unexpected|not consumed/);
    expect(fake.closedIds).toContain('block:b1');
    expect(lastResult(run).body).toContain('reason=unexpected');
    expect(fs.existsSync(fake.envFile)).toBe(false);
    expect(logs.join('\n')).toContain('worker ended reason=unexpected');
  });

  test('M2: failed rex run closes a stray block carrying this worker label', async () => {
    const run = mkRun();
    const fake = makeFake({
      runFail: true,
      blocks: [{ block_id: 'block:stray', label: `coder-${run.sid}` }, { block_id: 'block:other', label: 'coder-someone-else' }],
    });
    const { p } = runWith(run, fake);
    await expect(p).rejects.toThrow(/rex run failed/);
    expect(idx(fake, 'block', 'ls', '-s', 'session:s1', '--json')).toBeGreaterThan(-1);
    expect(fake.closedIds).toEqual(['block:stray']);
    expect(lastResult(run).body).toContain('reason=unexpected');
  });

  test('M3: a failing rex call logs "Command failed: rex <cmd> exit=<code>"; exit 3 from block/capture is silent', async () => {
    const logs = [];
    const exec = async (bin, argv) => ({ code: argv[0] === 'ls' ? 4 : 3, stdout: '', stderr: '' });
    const ctx = R().makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec, log: (l) => logs.push(l) });
    await ctx.rex(['ls', '--json']);
    await ctx.rex(['block', 'call', '-b', 'block:b1', 'process', '{}'], { autostart: false });
    await ctx.rex(['capture', '-b', 'block:b1']);
    expect(logs).toEqual(['Command failed: rex ls exit=4']);
  });

  test('m3: every non-launch rex call passes --autostart=false, launch calls do not', async () => {
    const run = mkRun();
    const fake = makeFake({ onRun: (f) => { f.state = 'gone'; } });
    const { p } = runWith(run, fake);
    await expect(p).rejects.toThrow(/pane-died/);
    expect(fake.noStart).toEqual(expect.arrayContaining(['block', 'capture']));
    expect(fake.noStart).not.toContain('ls');
    expect(fake.noStart).not.toContain('new');
    expect(fake.noStart).not.toContain('run');
  });

  test('m5: the synthetic result is sealed before runner.json is cleared', async () => {
    const run = mkRun();
    const fake = makeFake({ onRun: (f) => { f.state = 'gone'; } });
    const realUnlink = fs.unlinkSync;
    let resultSealedWhenRecordCleared = null;
    fs.unlinkSync = (f, ...rest) => {
      if (String(f).endsWith(path.join(run.sid, 'runner.json'))) resultSealedWhenRecordCleared = outboxLines(run).some((m) => m.type === 'result');
      return realUnlink(f, ...rest);
    };
    try { await expect(runWith(run, fake).p).rejects.toThrow(/pane-died/); } finally { fs.unlinkSync = realUnlink; }
    expect(resultSealedWhenRecordCleared).toBe(true);
  });
});

describe('rex-runner BLOCK_SCRIPT and CLI (stubs only)', () => {
  const runScript = (envFile, launch, env = {}) => spawnSync('/bin/bash', ['-c', R().BLOCK_SCRIPT, '_', envFile, launch], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });

  test('M2: BLOCK_SCRIPT aborts with 97 when the env file cannot be sourced', () => {
    const run = mkRun();
    fs.writeFileSync(run.launchScript, `#!/bin/bash\necho started > "${run.runDir}/started"\n`, { mode: 0o755 });
    const r = runScript(path.join(run.runDir, 'missing-env'), run.launchScript);
    expect(r.status).toBe(97);
    expect(fs.existsSync(path.join(run.runDir, 'started'))).toBe(false);
  });

  test('m1: BLOCK_SCRIPT deletes the env file even when the sourced PATH has no rm', () => {
    const run = mkRun();
    const envFile = path.join(run.runDir, 'envf');
    fs.writeFileSync(envFile, "export PATH='/nonexistent'\n");
    fs.writeFileSync(run.launchScript, '#!/bin/bash\n', { mode: 0o755 });
    expect(runScript(envFile, run.launchScript).status).toBe(0);
    expect(fs.existsSync(envFile)).toBe(false);
  });

  test('m11: runLaunchFromMeta passes a numeric default --timeout-ms', async () => {
    const run = mkRun();
    const spawned = [];
    const ctx = { rex: async (a) => (a[0] === 'ls' ? { code: 0, stdout: JSON.stringify([{ session_id: 'session:s1', label: 'advisor' }]), stderr: '' } : { code: 0, stdout: '', stderr: '' }) };
    await R().runLaunchFromMeta({
      meta: { sid: run.sid, launchScript: run.launchScript, promptFile: run.promptFile }, agent: 'coder', timeoutMs: undefined, env: testEnv(), ctx,
      lockDir: path.join(tmp, 'lock-m11'), spawner: (cmd, args) => { spawned.push(args); return { unref() {} }; },
    });
    const v = spawned[0][spawned[0].indexOf('--timeout-ms') + 1];
    expect(Number(v)).toBeGreaterThan(0);
  });

  const cli = (args, env) => spawnSync(process.execPath, [path.join(import.meta.dir, '..', 'lib', 'rex-runner.js'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ADVISOR_RUNS_ROOT: path.join(tmp, 'runs'), ...env } });

  test('m5: --block-state prints unknown when runner.json is missing', () => {
    const run = mkRun();
    const r = cli(['--block-state', '--sid', run.sid]);
    expect(r.stdout.trim()).toBe('unknown');
  });

  // Stub rex: logs argv, answers ls/new/run/capture/block; close exit code from STUB_CLOSE_EXIT.
  function mkStub() {
    const stub = path.join(tmp, `stub-rex-${++n}`);
    fs.writeFileSync(stub, [
      '#!/bin/bash',
      'echo "$*" >> "$STUB_LOG"',
      'for x in "$@"; do case "$x" in unix:/[!/]*) echo "invalid server $x" >&2; exit 2;; esac; done',
      'a=("$@"); [ "${a[0]}" = "--autostart=false" ] && a=("${a[@]:1}")',
      'case "${a[0]}" in',
      '  ls) echo "[]";;',
      '  new) echo \'{"session_id":"session:s1"}\';;',
      '  run) [ -n "$STUB_RUN_SLEEP" ] && sleep "$STUB_RUN_SLEEP"; [ -n "$STUB_RUN_FAIL" ] && { echo "request timed out" >&2; exit 1; }; echo \'{"window_id":"window:w1","block_ids":["block:b1"]}\';;',
      '  capture) echo SCREEN;;',
      '  block) case "${a[1]}" in',
      '    close) exit "${STUB_CLOSE_EXIT:-0}";;',
      '    ls) case " ${a[*]} " in *" -s "*) echo "{\\"blocks\\":[{\\"block_id\\":\\"block:stray\\",\\"label\\":\\"$STUB_LABEL\\"}]}";; *) echo "requires one session. Pass -s SESSION" >&2; exit 2;; esac;;',
      '    *) echo \'{"last_exit":null}\';;',
      '  esac;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
    return stub;
  }
  async function sigtermRun(closeExit) {
    const run = mkRun();
    const stub = mkStub();
    const stubLog = path.join(tmp, `stub-log-${n}`);
    fs.writeFileSync(stubLog, '');
    const child = spawn(process.execPath, [path.join(import.meta.dir, '..', 'lib', 'rex-runner.js'), '--run', '--sid', run.sid, '--agent', 'coder',
      '--launch-script', run.launchScript, '--prompt-file', run.promptFile, '--timeout-ms', '60000'], {
      stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, ADVISOR_RUNS_ROOT: path.join(tmp, 'runs'), ADVISOR_REX_BIN: stub, STUB_LOG: stubLog, STUB_CLOSE_EXIT: String(closeExit), TMPDIR: tmp },
    });
    const exited = new Promise((r) => child.on('exit', r));
    for (let i = 0; i < 100 && !fs.existsSync(path.join(run.runDir, 'runner.json')); i++) await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(true);
    child.kill('SIGTERM');
    await exited;
    return { run, log: fs.readFileSync(stubLog, 'utf8') };
  }

  test('M4: SIGTERM closes the block, removes the env file and clears runner.json', async () => {
    const { run, log } = await sigtermRun(0);
    expect(log).toMatch(/block close block:b1/);
    expect(fs.readdirSync(run.runDir).filter((f) => f.startsWith('rex-env-'))).toEqual([]);
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  }, 20000);

  test('M4: SIGTERM keeps runner.json when the close failed', async () => {
    const { run, log } = await sigtermRun(1);
    expect(log).toMatch(/block close block:b1/);
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(true);
    expect(fs.readdirSync(run.runDir).filter((f) => f.startsWith('rex-env-'))).toEqual([]);
  }, 20000);

  const rexRunnerJs = path.join(import.meta.dir, '..', 'lib', 'rex-runner.js');
  const baseEnv = (extra) => ({ PATH: process.env.PATH, HOME: process.env.HOME, ADVISOR_RUNS_ROOT: path.join(tmp, 'runs'), ...extra });
  const meta1 = (r) => ({ sid: r.sid, launchScript: r.launchScript, promptFile: r.promptFile });
  const cliLaunch = (meta) => spawnSync(process.execPath, [rexRunnerJs, '--launch-from-meta', '--agent', 'coder', '--timeout-ms', '800'], {
    encoding: 'utf8', input: JSON.stringify(meta),
    env: baseEnv({ ADVISOR_REX_BIN: mkStub(), ADVISOR_REX_LOCK_DIR: path.join(tmp, `lock-${++n}`), STUB_LOG: path.join(tmp, `stub-log-${++n}`) }),
  });

  test('r2 M1: ensemble whose 2nd runDir is missing exits 1 (a worker already runs), not 3', async () => {
    const a = mkRun();
    const b = mkRun();
    fs.rmSync(b.runDir, { recursive: true });
    const r = cliLaunch({ sessions: [meta1(a), meta1(b)] });
    expect(r.status).toBe(1);
    await new Promise((res) => setTimeout(res, 2500)); // let the spawned supervisor reach its 800ms timeout
  }, 20000);

  test('r2 M1: a single session whose launch fails exits 3 and leaves no backend marker', () => {
    const a = mkRun();
    fs.mkdirSync(path.join(a.runDir, 'rex-runner.log')); // openSync of the log fails with EISDIR
    const r = cliLaunch(meta1(a));
    expect(r.status).toBe(3);
    expect(fs.existsSync(path.join(a.runDir, 'backend'))).toBe(false);
  });

  async function sigtermWhileRunPending(runFail) {
    const run = mkRun();
    const stubLog = path.join(tmp, `stub-log-${++n}`);
    fs.writeFileSync(stubLog, '');
    const child = spawn(process.execPath, [rexRunnerJs, '--run', '--sid', run.sid, '--agent', 'coder', '--launch-script', run.launchScript,
      '--prompt-file', run.promptFile, '--timeout-ms', '60000'], {
      stdio: 'ignore',
      env: baseEnv({ ADVISOR_REX_BIN: mkStub(), ADVISOR_REX_LOCK_DIR: path.join(tmp, `lock-${++n}`), STUB_LOG: stubLog, STUB_RUN_SLEEP: '1.5', STUB_LABEL: `coder-${run.sid}`, ...(runFail ? { STUB_RUN_FAIL: '1' } : {}) }),
    });
    const exited = new Promise((r) => child.on('exit', r));
    for (let i = 0; i < 200 && !/^run /m.test(fs.readFileSync(stubLog, 'utf8')); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
    child.kill('SIGTERM');
    await exited;
    return { run, log: fs.readFileSync(stubLog, 'utf8') };
  }

  test('r2 M4a: SIGTERM while rex run is pending waits for it, then captures and closes the new block', async () => {
    const { run, log } = await sigtermWhileRunPending(false);
    expect(log).toMatch(/block close block:b1/);
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
    expect(fs.readdirSync(run.runDir).filter((f) => f.startsWith('rex-env-'))).toEqual([]);
  }, 20000);

  test('r2 M4a: SIGTERM while rex run fails late closes stray blocks carrying the worker label', async () => {
    const { run, log } = await sigtermWhileRunPending(true);
    expect(log).toMatch(/block close block:stray/);
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  }, 20000);

  test('r2 m1: usage text does not advertise --tui', () => {
    const r = cli([]);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain('--tui');
  });
});

describe('rex-runner review-2 fixes (fake rex exec)', () => {
  const lsCtx = (onLs) => ({
    rex: async (a) => {
      if (a[0] !== 'ls') return { code: 0, stdout: '', stderr: '' };
      if (onLs) await onLs();
      return { code: 0, stdout: JSON.stringify([{ session_id: 'session:s1', label: 'advisor' }]), stderr: '' };
    },
  });
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const lockPath = (tag) => path.join(tmp, `lock-${tag}-${++n}`);

  test('r2 M1: ensemble whose 2nd runDir is missing sets err.spawned to 1', async () => {
    const a = mkRun();
    const b = mkRun();
    fs.rmSync(b.runDir, { recursive: true });
    const sids = [];
    let err;
    try {
      await R().runLaunchFromMeta({
        meta: { sessions: [a, b].map((r) => ({ sid: r.sid, launchScript: r.launchScript, promptFile: r.promptFile })) }, agent: 'coder', env: testEnv(), ctx: lsCtx(), lockDir: lockPath('m1'),
        spawner: (cmd, args) => { sids.push(args[args.indexOf('--sid') + 1]); return { unref() {} }; },
      });
    } catch (e) { err = e; }
    expect(sids).toEqual([a.sid]);
    expect(err).toBeDefined();
    expect(err.spawned).toBe(1);
  });

  test('r2 M1: no backend marker is left when the spawn itself fails', async () => {
    const a = mkRun();
    let err;
    try {
      await R().runLaunchFromMeta({
        meta: { sid: a.sid, launchScript: a.launchScript, promptFile: a.promptFile }, agent: 'coder', env: testEnv(), ctx: lsCtx(), lockDir: lockPath('m1b'),
        spawner: () => { throw new Error('spawn EAGAIN'); },
      });
    } catch (e) { err = e; }
    expect(err.spawned).toBe(0);
    expect(fs.existsSync(path.join(a.runDir, 'backend'))).toBe(false);
  });

  test('r2 M3: a Stop sentinel naming a missing transcript still closes the block, seals the outbox and clears the record', async () => {
    const run = mkRun();
    const fake = makeFake({
      onRun: (f) => {
        const sentinel = /CLAUDE_I_SENTINEL='([^']+)'/.exec(f.envText)[1];
        setTimeout(() => {
          fs.writeFileSync(sentinel + '.json', JSON.stringify({ transcript_path: path.join(run.runDir, 'no-such-transcript.jsonl') }));
          fs.writeFileSync(sentinel, '');
        }, 300);
      },
    });
    await expect(runWith(run, fake).p).rejects.toThrow();
    expect(fake.closedIds).toContain('block:b1');
    expect(lastResult(run).body).toContain('reason=stop-hook-but-no-result');
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  });

  test('r2 M4b: hard timeout while rex run is pending reports timeout (not pane-died) and closes the late block', async () => {
    const run = mkRun();
    const fake = makeFake({ runDelayMs: 500 });
    const { p } = runWith(run, fake, { timeoutMs: 150, launchWaitMs: 3000 });
    await expect(p).rejects.toThrow(/timed out after/);
    expect(fake.closedIds).toContain('block:b1');
    expect(lastResult(run).body).toContain('reason=timeout');
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  });

  test('r2 M4b: hard timeout while rex run later fails closes stray blocks carrying the worker label', async () => {
    const run = mkRun();
    const fake = makeFake({ runDelayMs: 500, runFail: true, blocks: [{ block_id: 'block:stray', label: `coder-${run.sid}` }] });
    const { p } = runWith(run, fake, { timeoutMs: 150, launchWaitMs: 3000 });
    await expect(p).rejects.toThrow(/timed out after/);
    expect(idx(fake, 'block', 'ls', '-s', 'session:s1', '--json')).toBeGreaterThan(-1);
    expect(fake.closedIds).toEqual(['block:stray']);
    expect(lastResult(run).body).toContain('reason=timeout');
  });

  test('r2 m2: a failing liveness probe logs "probe failed", never "Command failed"; terminal calls keep the prefix', async () => {
    const logs = [];
    const ctx = R().makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec: async () => ({ code: 4, stdout: '', stderr: '' }), log: (l) => logs.push(l) });
    expect(await R().blockState(ctx, 'block:b1')).toBe('unknown');
    expect(logs).toEqual(['[rex-runner] probe failed: rex block call exit=4']);
    await ctx.rex(['block', 'close', 'block:b1'], { autostart: false });
    expect(logs[1]).toBe('Command failed: rex block close exit=4');
  });

  test('r2 m5: a live lock holder makes ensureSession time out and throw (never proceeds without the lock)', async () => {
    const lockDir = lockPath('live');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
    await expect(R().ensureSession(lsCtx(), { lockDir, cwd: tmp, lockTimeoutMs: 400 })).rejects.toThrow(/rex session lock busy/);
    expect(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8')).toBe(String(process.pid));
  });

  test('r2 m5: a lock whose pid is dead is broken by rename and acquired, then released', async () => {
    const lockDir = lockPath('dead');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), String(spawnSync(process.execPath, ['-e', '0']).pid));
    expect(await R().ensureSession(lsCtx(), { lockDir, cwd: tmp, lockTimeoutMs: 3000 })).toBe('session:s1');
    expect(fs.existsSync(lockDir)).toBe(false);
    expect(fs.readdirSync(tmp).filter((f) => f.startsWith(`${path.basename(lockDir)}.stale.`))).toEqual([]);
  });

  test('r2 m5: a pid-less lock older than 30s is stale', async () => {
    const lockDir = lockPath('old');
    fs.mkdirSync(lockDir);
    const past = new Date(Date.now() - 40000);
    fs.utimesSync(lockDir, past, past);
    expect(await R().ensureSession(lsCtx(), { lockDir, cwd: tmp, lockTimeoutMs: 3000 })).toBe('session:s1');
  });

  test('r2 m5: two concurrent acquirers run one at a time', async () => {
    const lockDir = lockPath('conc');
    let active = 0;
    let max = 0;
    const ctx = lsCtx(async () => { active += 1; max = Math.max(max, active); await sleepMs(80); active -= 1; });
    const ids = await Promise.all([R().ensureSession(ctx, { lockDir, cwd: tmp }), R().ensureSession(ctx, { lockDir, cwd: tmp })]);
    expect(ids).toEqual(['session:s1', 'session:s1']);
    expect(max).toBe(1);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  test('r2 m6: cleanup racing captureThenClose appends the scrollback to claude.log once', async () => {
    const run = mkRun();
    let racer = null;
    let raced = false;
    let ctx2;
    const fake = makeFake({ state: 'exited', onCapture: () => { if (!raced) { raced = true; racer = R().captureThenClose(ctx2, 'block:b1', run.runDir); } } });
    ctx2 = R().makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec: fake.exec });
    await expect(runWith(run, fake).p).rejects.toThrow(/pane-died/);
    await racer;
    expect(fs.readFileSync(run.logFile, 'utf8').split('SCREEN-TEXT').length - 1).toBe(1);
    expect(fake.closedIds).toContain('block:b1');
  });

  test('r2 m10: the --run child keeps REX_SERVER (rex reads it) but loses the claude-in-claude vars', async () => {
    const a = mkRun();
    let childEnv;
    await R().runLaunchFromMeta({
      meta: { sid: a.sid, launchScript: a.launchScript, promptFile: a.promptFile }, agent: 'coder', env: { ...testEnv(), REX_SERVER: '/iso/s.sock' }, ctx: lsCtx(), lockDir: lockPath('m10'),
      spawner: (cmd, args, opts) => { childEnv = opts.env; return { unref() {} }; },
    });
    expect(childEnv.REX_SERVER).toBe('/iso/s.sock');
    expect(childEnv.CLAUDECODE).toBeUndefined();
    expect(childEnv.TMUX).toBeUndefined();
  });
});

describe('rex-runner MULTIPLEX tiling (fake rex exec)', () => {
  const wk = (n, win, label) => ({ block_id: `block:${n}`, window_id: win, label: label || `coder-1796990${String(n).padStart(3, '0')}-a1b2c${n % 10}` });
  const mux = { ...testEnv(), ADVISOR_TMUX_MULTIPLEX: '1' };
  const go = async (fake, env) => { const run = mkRun(); const { p } = runWith(run, fake, { env, timeoutMs: 400 }); await p.catch(() => {}); return fake.runArgvs; };

  test('mx1: MULTIPLEX unset -> plain run, no --split and no block ls', async () => {
    const fake = makeFake({ blocks: [wk(1, 'window:w1')] });
    const runs = await go(fake, testEnv());
    expect(runs[0]).not.toContain('--split');
    expect(idx(fake, 'block', 'ls')).toBe(-1);
  });

  test('mx2: MULTIPLEX=1 with one live worker block -> --split right, -b that block, ratio 50', async () => {
    const fake = makeFake({ blocks: [{ block_id: 'block:sh', window_id: 'window:w0', label: 'shell' }, wk(1, 'window:w1')] });
    const runs = await go(fake, mux);
    const a = runs[0];
    expect(a.slice(a.indexOf('--split'), a.indexOf('--split') + 2)).toEqual(['--split', 'right']);
    expect(a.slice(a.indexOf('-b'), a.indexOf('-b') + 2)).toEqual(['-b', 'block:1']);
    expect(a.slice(a.indexOf('--ratio'), a.indexOf('--ratio') + 2)).toEqual(['--ratio', '50']);
    expect(a.indexOf('-b')).toBeLessThan(a.indexOf('--'));
  });

  test('mx3: two workers in the window -> --split below the newest', async () => {
    const fake = makeFake({ blocks: [wk(1, 'window:w1'), wk(2, 'window:w1')] });
    const a = (await go(fake, mux))[0];
    expect(a[a.indexOf('--split') + 1]).toBe('below');
    expect(a[a.indexOf('-b') + 1]).toBe('block:2');
  });

  test('mx4: dead anchor, sched-* and unlabelled blocks are never anchors -> plain run', async () => {
    const fake = makeFake({
      states: { 'block:1': 'exited' },
      blocks: [wk(1, 'window:w1'), wk(2, 'window:w2', 'sched-nightly-1796990-a1b2c3'), { block_id: 'block:3', window_id: 'window:w3', label: 'shell' }, { block_id: 'block:4', window_id: 'window:w4', label: '' }],
    });
    const runs = await go(fake, mux);
    expect(runs[0]).not.toContain('--split');
  });

  test('mx5: skips a dead newest block and anchors the next live one', async () => {
    const fake = makeFake({ states: { 'block:2': 'gone' }, blocks: [wk(1, 'window:w1'), wk(2, 'window:w2')] });
    const a = (await go(fake, mux))[0];
    expect(a[a.indexOf('-b') + 1]).toBe('block:1');
  });

  test('mx6: a window already holding 4 worker blocks -> new window (no --split)', async () => {
    const fake = makeFake({ blocks: [1, 2, 3, 4].map((n) => wk(n, 'window:w1')) });
    expect((await go(fake, mux))[0]).not.toContain('--split');
  });

  test('mx7: full window is skipped for a window with room', async () => {
    const fake = makeFake({ blocks: [wk(5, 'window:w2'), ...[1, 2, 3, 4].map((n) => wk(n, 'window:w1'))].reverse() });
    const a = (await go(fake, mux))[0];
    expect(a[a.indexOf('-b') + 1]).toBe('block:5');
  });

  test('mx8: anchor vanished (exit 3) -> retried once as a plain run', async () => {
    const fake = makeFake({ blocks: [wk(1, 'window:w1')] });
    const orig = fake.exec;
    fake.exec = (bin, argv) => (argv.includes('--split') ? (fake.runArgvs.push(argv), Promise.resolve({ code: 3, stdout: '', stderr: 'block target not found' })) : orig(bin, argv));
    const runs = await go(fake, mux);
    expect(runs.length).toBe(2);
    expect(runs[0]).toContain('--split');
    expect(runs[1]).not.toContain('--split');
    expect(fake.closedIds).toContain('block:b1');
  });

  test('mx9: anchor pick and run happen under the session lock', async () => {
    const run = mkRun();
    const lockDir = path.join(tmp, `lock-${run.sid}`);
    const fake = makeFake({ blocks: [wk(1, 'window:w1')] });
    const orig = fake.exec;
    let heldAtLs = null; let heldAtRun = null;
    fake.exec = (bin, argv) => {
      let a = argv[0] === '--autostart=false' ? argv.slice(1) : argv;
      if (a[0] === '--timeout') a = a.slice(2);
      if (a[0] === 'block' && a[1] === 'ls') heldAtLs = fs.existsSync(lockDir);
      if (a[0] === 'run') heldAtRun = fs.existsSync(lockDir);
      return orig(bin, argv);
    };
    const { p } = runWith(run, fake, { env: mux, timeoutMs: 400, lockDir });
    await p.catch(() => {});
    expect(heldAtLs).toBe(true);
    expect(heldAtRun).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);
  });
});

describe.skipIf(!fs.existsSync(REX_APP_BIN))('rex-runner LIVE (isolated rex server)', () => {
  let dir; let sock; let server;
  const gargs = () => ['--autostart=false', '-S', sock];
  const rexSync = (args) => spawnSync(REX_APP_BIN, [...gargs(), ...args], { encoding: 'utf8' });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join('/tmp', 'rxl-'));
    sock = path.join(dir, 's.sock');
    server = spawn(REX_APP_BIN, ['server', 'run', '--listen', sock, '--state-dir', path.join(dir, 'state'), '--restore=false'], {
      stdio: 'ignore', env: { ...process.env, REX_PROBE_SERVER_ONLY: '1' },
    });
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(sock) && rexSync(['version']).status === 0) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('isolated rex server did not come up');
  }, 30000);
  afterAll(() => {
    try { server.kill('SIGTERM'); } catch (_) { /* gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('--run style supervision: keep-open block, env scrub, runner.json, close, screen logged', async () => {
    const run = mkRun();
    fs.writeFileSync(run.launchScript, [
      '#!/bin/bash',
      'd="$(dirname "$0")"',
      'echo "PR=${PROBE_RUNNER_VAR:-absent}"',
      'echo "SO=${REX_PROBE_SERVER_ONLY:-absent}"',
      'echo "CC=${CLAUDECODE:-absent}"',
      'echo "BL=${REX_BLOCK:-absent}"',
      'echo "SID=${ADVISOR_SID:-absent}"',
      '{ echo "PR=${PROBE_RUNNER_VAR:-absent}"; echo "SO=${REX_PROBE_SERVER_ONLY:-absent}"; echo "CC=${CLAUDECODE:-absent}"; echo "BL=${REX_BLOCK:-absent}"; echo "SID=${ADVISOR_SID:-absent}"; } > "$d/probe.txt"',
      'sleep 3',
      'echo \'{"type":"result","body":"live-ok","from":"worker"}\' >> "$d/channel/outbox.jsonl"',
      '',
    ].join('\n'), { mode: 0o755 });

    const argvs = [];
    const exec = (bin, argv) => new Promise((resolve) => {
      argvs.push(argv);
      execFile(bin, argv, { encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
    });
    const env = { ...process.env, PROBE_RUNNER_VAR: 'runner-ok' };
    for (const k of STRIP) delete env[k];
    const logs = [];
    const p = R().spawnHeadlessRex({
      sid: run.sid, agent: 'coder', launchScript: run.launchScript, promptFile: run.promptFile, logFile: run.logFile,
      timeoutMs: 40000, env, rexBin: REX_APP_BIN, globalArgs: gargs(), exec, lockDir: path.join(dir, 'lock'), cwd: tmp, log: (l) => logs.push(l),
    });

    let rec = null;
    for (let i = 0; i < 100 && !rec; i++) {
      try { rec = JSON.parse(fs.readFileSync(path.join(run.runDir, 'runner.json'), 'utf8')); } catch (_) { await new Promise((r) => setTimeout(r, 100)); }
    }
    expect(rec.backend).toBe('rex');
    expect(rec.block_id).toMatch(/^block:/);
    expect(rec.rex_server).toBe(sock);

    expect(await p).toBe('live-ok');

    expect(argvs.find((a) => a[3] === 'run')).toContain('--keep-open');
    const probe = fs.readFileSync(path.join(run.runDir, 'probe.txt'), 'utf8');
    expect(probe).toContain('PR=runner-ok');
    expect(probe).toContain('SO=absent');
    expect(probe).toContain('CC=absent');
    expect(probe).toContain(`BL=${rec.block_id}`);
    expect(probe).toContain(`SID=${run.sid}`);
    expect(rexSync(['block', 'call', '-b', rec.block_id, 'process', '{}']).status).toBe(3);
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
    expect(fs.readFileSync(run.logFile, 'utf8')).toContain('PR=runner-ok');
    expect(fs.readdirSync(run.runDir).filter((f) => f.startsWith('rex-env-'))).toEqual([]);
    expect(logs.join('\n')).not.toContain('env file not consumed');
  }, 60000);

  test('MULTIPLEX=1: two worker blocks land in one window (live split)', async () => {
    const sids = ['1796990001-a1b2c3', '1796990002-d4e5f6'];
    const runs = sids.map(() => mkRun());
    const exec = (bin, argv) => new Promise((resolve) => {
      execFile(bin, argv, { encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
    });
    const env = { ...process.env, ADVISOR_TMUX_MULTIPLEX: '1' };
    for (const k of STRIP) delete env[k];
    const ps = [];
    const recs = [];
    for (let i = 0; i < 2; i++) {
      const run = runs[i];
      fs.writeFileSync(run.launchScript, `#!/bin/bash\nsleep 6\necho '{"type":"result","body":"mx-ok","from":"worker"}' >> "$(dirname "$0")/channel/outbox.jsonl"\n`, { mode: 0o755 });
      ps.push(R().spawnHeadlessRex({
        sid: sids[i], agent: 'coder', launchScript: run.launchScript, promptFile: run.promptFile, logFile: run.logFile,
        timeoutMs: 40000, env, rexBin: REX_APP_BIN, globalArgs: gargs(), exec, lockDir: path.join(dir, 'lock-mx'), cwd: tmp, log: () => {},
      }));
      let rec = null;
      for (let j = 0; j < 100 && !rec; j++) {
        try { rec = JSON.parse(fs.readFileSync(path.join(run.runDir, 'runner.json'), 'utf8')); } catch (_) { await new Promise((r) => setTimeout(r, 100)); }
      }
      recs.push(rec);
    }
    const ls = JSON.parse(rexSync(['block', 'ls', '-s', 'advisor', '--json']).stdout);
    const win = (id) => ls.blocks.find((b) => b.block_id === id).window_id;
    expect(win(recs[0].block_id)).toBe(win(recs[1].block_id));
    expect(recs[1].window_id).toBe(recs[0].window_id);
    expect(await Promise.all(ps)).toEqual(['mx-ok', 'mx-ok']);
  }, 60000);
});

describe('rex-runner review-3 fixes (fake rex exec)', () => {
  const lsCtx = (onLs) => ({
    rex: async (a) => {
      if (a[0] !== 'ls') return { code: 0, stdout: '', stderr: '' };
      if (onLs) await onLs();
      return { code: 0, stdout: JSON.stringify([{ session_id: 'session:s1', label: 'advisor' }]), stderr: '' };
    },
  });
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const lockPath = (tag) => path.join(tmp, `lock3-${tag}-${++n}`);
  const mux = { ...testEnv(), ADVISOR_TMUX_MULTIPLEX: '1' };
  const wk = (k, win, label) => ({ block_id: `block:${k}`, window_id: win, label: label || `coder-1796990${String(k).padStart(3, '0')}-a1b2c${k % 10}` });
  const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

  test('r3 M1: a breaker that lost the race never steals the live lock another breaker just took', async () => {
    const lockDir = lockPath('steal');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), String(deadPid()));
    const events = [];
    const real = { renameSync: fs.renameSync, mkdirSync: fs.mkdirSync };
    let fired = false;
    const competitorBreaksAndAcquires = () => { // another process: breaks the dead lock and takes a fresh one with a live pid
      if (fired) return;
      fired = true;
      real.renameSync(lockDir, `${lockDir}.sim`);
      fs.rmSync(`${lockDir}.sim`, { recursive: true, force: true });
      real.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'pid'), String(process.ppid));
      events.push('A-acquire');
      setTimeout(() => { fs.rmSync(lockDir, { recursive: true, force: true }); events.push('A-release'); }, 250);
    };
    fs.renameSync = (src, dst) => { if (src === lockDir && !fs.existsSync(`${lockDir}.break`)) competitorBreaksAndAcquires(); return real.renameSync(src, dst); };
    fs.mkdirSync = (p, ...rest) => { if (p === `${lockDir}.break`) competitorBreaksAndAcquires(); return real.mkdirSync(p, ...rest); };
    try {
      await R().ensureSession(lsCtx(() => events.push('B-run')), { lockDir, cwd: tmp, lockTimeoutMs: 5000 });
    } finally { fs.renameSync = real.renameSync; fs.mkdirSync = real.mkdirSync; }
    expect(events).toEqual(['A-acquire', 'A-release', 'B-run']);
    expect(fs.existsSync(lockDir)).toBe(false);
    expect(fs.existsSync(`${lockDir}.break`)).toBe(false);
  });

  test('r3 m12: the default lock dir is stable under HOME/.advisor, not TMPDIR', async () => {
    const savedLock = process.env.ADVISOR_REX_LOCK_DIR;
    delete process.env.ADVISOR_REX_LOCK_DIR;
    const want = path.join(process.env.HOME, '.advisor', 'advisor-rex-lock');
    let held = null;
    try { await R().ensureSession(lsCtx(() => { held = fs.existsSync(want); }), { cwd: tmp }); } finally { if (savedLock !== undefined) process.env.ADVISOR_REX_LOCK_DIR = savedLock; }
    expect(held).toBe(true);
    expect(fs.existsSync(want)).toBe(false);
  });

  test('r3 M2a: runLaunchFromMeta hands the parent session id to every --run child via --session-id', async () => {
    const a = mkRun();
    const b = mkRun();
    const spawned = [];
    await R().runLaunchFromMeta({
      meta: { sessions: [a, b].map((r) => ({ sid: r.sid, launchScript: r.launchScript, promptFile: r.promptFile })) }, agent: 'coder', env: testEnv(), ctx: lsCtx(), lockDir: lockPath('sid'),
      spawner: (cmd, args) => { spawned.push(args); return { unref() {} }; },
    });
    expect(spawned.map((args) => args[args.indexOf('--session-id') + 1])).toEqual(['session:s1', 'session:s1']);
  });

  test('r3 M2a: a child given a session id never calls ls or new', async () => {
    const run = mkRun();
    const fake = makeFake();
    const { p } = runWith(run, fake, { timeoutMs: 400, sessionId: 'session:given' });
    await p.catch(() => {});
    expect(idx(fake, 'ls')).toBe(-1);
    expect(idx(fake, 'new')).toBe(-1);
    expect(fake.runArgv.slice(fake.runArgv.indexOf('-s'), fake.runArgv.indexOf('-s') + 2)).toEqual(['-s', 'session:given']);
  });

  test('r3 M2b: lock held by a live pid -> MULTIPLEX worker still starts a block (unanchored) and never ends reason=unexpected', async () => {
    const run = mkRun();
    const lockDir = lockPath('busy');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), String(process.ppid));
    const fake = makeFake({ blocks: [wk(1, 'window:w1')] });
    const { p, logs } = runWith(run, fake, { env: mux, timeoutMs: 1500, lockDir, sessionId: 'session:s1', placeLockMs: 200 });
    await p.catch(() => {});
    expect(fake.runArgvs.length).toBe(1);
    expect(fake.runArgvs[0]).not.toContain('--split');
    expect(logs.join('\n')).not.toContain('reason=unexpected');
    expect(lastResult(run).body).not.toContain('reason=unexpected');
    expect(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8')).toBe(String(process.ppid));
    fs.rmSync(lockDir, { recursive: true, force: true });
  });

  test('r3 M2c: under the lock pickAnchor probes at most 2 candidates and bounds block ls and each probe with --timeout 2s', async () => {
    const run = mkRun();
    const ids = [1, 2, 3, 4];
    const fake = makeFake({ states: Object.fromEntries(ids.map((k) => [`block:${k}`, 'exited'])), blocks: ids.map((k) => wk(k, `window:w${k}`)) });
    const { p } = runWith(run, fake, { env: mux, timeoutMs: 400, sessionId: 'session:s1' });
    await p.catch(() => {});
    expect(fake.calls.filter((c) => c[0] === 'block' && c[1] === 'call' && c[3] !== 'block:b1').length).toBe(2);
    expect(fake.timeouts.filter((t) => t.startsWith('block ls')).length).toBe(1);
    expect(fake.timeouts.filter((t) => t.startsWith('block call'))).toEqual(['block call 2s', 'block call 2s'].map((t) => `${t.split(' ').slice(0, 2).join(' ')} ${t.split(' ')[2]}`).slice(0, 2));
    expect(fake.timeouts.every((t) => t.endsWith('--timeout') === false && /\s2s$/.test(t))).toBe(true);
    expect(fake.runArgvs[0]).not.toContain('--split');
  });

  test('r3 m4: a rex run that resolves after the launch wait closes its late block', async () => {
    const run = mkRun();
    const fake = makeFake({ runDelayMs: 500 });
    const { p } = runWith(run, fake, { timeoutMs: 150, launchWaitMs: 100 });
    await expect(p).rejects.toThrow(/timed out after/);
    await sleepMs(900);
    expect(fake.closedIds).toContain('block:b1');
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  });

  test('r3 m6: the capture loser waits for the winner, so scrollback is appended exactly once and not lost', async () => {
    const run = mkRun();
    let closed = false;
    const exec = async (bin, argv) => {
      const a = argv[0] === '--autostart=false' ? argv.slice(1) : argv;
      if (a[0] === 'capture') { await sleepMs(250); return closed ? { code: 3, stdout: '', stderr: 'gone' } : { code: 0, stdout: 'SCREEN-TEXT\n', stderr: '' }; }
      if (a[0] === 'block' && a[1] === 'close') { closed = true; return { code: 0, stdout: '', stderr: '' }; }
      return { code: 0, stdout: '', stderr: '' };
    };
    const ctx = R().makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec });
    const winner = R().captureThenClose(ctx, 'block:b1', run.runDir, run.logFile);
    await sleepMs(50);
    const loser = R().captureThenClose(ctx, 'block:b1', run.runDir, run.logFile);
    await Promise.all([winner, loser]);
    expect(fs.readFileSync(run.logFile, 'utf8').split('SCREEN-TEXT').length - 1).toBe(1);
    expect(closed).toBe(true);
  });

  test('r3 m8: runner.json rex_server records an inherited non-empty REX_SERVER when ADVISOR_REX_SERVER is unset', async () => {
    const run = mkRun();
    const fake = makeFake();
    const { p } = runWith(run, fake, { env: { ...testEnv(), REX_SERVER: '/iso/inherited.sock' }, timeoutMs: 1200 });
    let rec = null;
    for (let i = 0; i < 100 && !rec; i++) {
      try { rec = JSON.parse(fs.readFileSync(path.join(run.runDir, 'runner.json'), 'utf8')); } catch (_) { await sleepMs(20); }
    }
    await p.catch(() => {});
    expect(rec.rex_server).toBe('/iso/inherited.sock');
  });

  test('r3 m11: a custom-sid worker label counts as a tile (full window -> new window), sched-* and shell do not', async () => {
    const run = mkRun();
    const fake = makeFake({ blocks: [wk(1, 'window:w1'), wk(2, 'window:w1'), wk(3, 'window:w1', 'coder-rex-test'), wk(4, 'window:w1', 'sched-nightly-1796990-a1b2c3'), { block_id: 'block:5', window_id: 'window:w1', label: 'shell' }] });
    const { p } = runWith(run, fake, { env: mux, timeoutMs: 400, sessionId: 'session:s1' });
    await p.catch(() => {});
    expect(fake.runArgvs[0]).toContain('--split');
    const fullFake = makeFake({ blocks: [wk(1, 'window:w1'), wk(2, 'window:w1'), wk(3, 'window:w1', 'coder-rex-test'), wk(6, 'window:w1', 'coder-another-custom')] });
    const run2 = mkRun();
    const { p: p2 } = runWith(run2, fullFake, { env: mux, timeoutMs: 400, sessionId: 'session:s1' });
    await p2.catch(() => {});
    expect(fullFake.runArgvs[0]).not.toContain('--split');
  });
});

describe('rex-runner SIGTERM during cleanup (stub rex)', () => {
  test('r3 m7: SIGTERM while cleanup is capturing waits for the seal, so the outbox gets its synthetic result', async () => {
    const run = mkRun();
    const stub = path.join(tmp, `stub-rex-m7-${++n}`);
    const stubLog = path.join(tmp, `stub-log-m7-${n}`);
    fs.writeFileSync(stubLog, '');
    fs.writeFileSync(stub, [
      '#!/bin/bash', 'echo "$*" >> "$STUB_LOG"',
      'a=("$@"); [ "${a[0]}" = "--autostart=false" ] && a=("${a[@]:1}")',
      'case "${a[0]}" in',
      '  ls) echo "[]";; new) echo \'{"session_id":"session:s1"}\';;',
      '  run) echo \'{"window_id":"window:w1","block_ids":["block:b1"]}\';;',
      '  capture) sleep 1.5; echo SCREEN;;',
      '  block) case "${a[1]}" in close) exit 0;; ls) echo \'{"blocks":[]}\';; *) echo \'{"last_exit":null}\';; esac;;',
      'esac', '',
    ].join('\n'), { mode: 0o755 });
    const child = spawn(process.execPath, [path.join(import.meta.dir, '..', 'lib', 'rex-runner.js'), '--run', '--sid', run.sid, '--agent', 'coder',
      '--launch-script', run.launchScript, '--prompt-file', run.promptFile, '--timeout-ms', '1500'], {
      stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, ADVISOR_RUNS_ROOT: path.join(tmp, 'runs'), ADVISOR_REX_BIN: stub, STUB_LOG: stubLog, TMPDIR: tmp },
    });
    const exited = new Promise((r) => child.on('exit', r));
    for (let i = 0; i < 300 && !/capture -b/.test(fs.readFileSync(stubLog, 'utf8')); i++) await new Promise((r) => setTimeout(r, 50));
    expect(/capture -b/.test(fs.readFileSync(stubLog, 'utf8'))).toBe(true);
    child.kill('SIGTERM');
    await exited;
    expect(lastResult(run).body).toContain('reason=timeout');
    expect(fs.existsSync(path.join(run.runDir, 'runner.json'))).toBe(false);
  }, 30000);
});

test('rex CLI calls never carry claude-in-claude vars (an autostarted server would pass them to every block)', () => {
  const { cliEnv } = require('../lib/rex-runner.js');
  const out = cliEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_ENTRYPOINT: 'cli', SSE_PORT: '1', PATH: '/bin', REX_SERVER: '/s.sock', HOME: '/h' });
  expect(out.CLAUDECODE).toBeUndefined();
  expect(out.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  expect(out.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
  expect(out.SSE_PORT).toBeUndefined();
  expect(out.PATH).toBe('/bin');
  expect(out.REX_SERVER).toBe('/s.sock');
  expect(out.HOME).toBe('/h');
});
