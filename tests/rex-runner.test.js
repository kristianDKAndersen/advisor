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
function makeFake({ state = 'alive', onRun, consume = true, runFail = false, blocks = [] } = {}) {
  const f = { calls: [], noStart: [], closedIds: [], state, envText: null, envMode: null, runArgv: null };
  f.exec = async (bin, rawArgv) => {
    let argv = rawArgv;
    if (argv[0] === '--autostart=false') { argv = argv.slice(1); f.noStart.push(argv[0]); }
    f.calls.push(argv);
    switch (argv[0]) {
      case 'ls': return { code: 0, stdout: '[]', stderr: '' };
      case 'new': return { code: 0, stdout: JSON.stringify({ session_id: 'session:s1' }), stderr: '' };
      case 'run': {
        f.runArgv = argv;
        const envFile = argv[argv.indexOf('_') + 1];
        f.envText = fs.readFileSync(envFile, 'utf8');
        f.envMode = fs.statSync(envFile).mode & 0o777;
        f.envFile = envFile;
        if (onRun) onRun(f);
        if (consume) setTimeout(() => { try { fs.unlinkSync(envFile); } catch (_) { /* gone */ } }, 5);
        if (runFail) return { code: 1, stdout: '', stderr: 'rex: request timed out' };
        return { code: 0, stdout: JSON.stringify({ window_id: 'window:w1', block_ids: ['block:b1'], revision: 1 }), stderr: '' };
      }
      case 'block':
        if (argv[1] === 'ls') return { code: 0, stdout: JSON.stringify({ blocks }), stderr: '' };
        if (argv[1] === 'close') { f.closed = true; f.closedIds.push(argv[2]); f.state = 'gone'; return { code: 0, stdout: '', stderr: '' }; }
        if (f.state === 'gone') return { code: 3, stdout: '', stderr: 'not found' };
        return { code: 0, stdout: f.state === 'exited' ? '{"last_exit":{"exit_code":0}}' : '{"last_exit":null}', stderr: '' };
      case 'capture':
        return f.state === 'gone' ? { code: 3, stdout: '', stderr: 'not found' } : { code: 0, stdout: 'SCREEN-TEXT\n', stderr: '' };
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
      'a=("$@"); [ "${a[0]}" = "--autostart=false" ] && a=("${a[@]:1}")',
      'case "${a[0]}" in',
      '  ls) echo "[]";;',
      '  new) echo \'{"session_id":"session:s1"}\';;',
      '  run) echo \'{"window_id":"window:w1","block_ids":["block:b1"]}\';;',
      '  capture) echo SCREEN;;',
      '  block) [ "${a[1]}" = "close" ] && exit "${STUB_CLOSE_EXIT:-0}"; echo \'{"last_exit":null}\';;',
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
