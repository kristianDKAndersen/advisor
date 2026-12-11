import { describe, test, expect, afterEach } from 'bun:test';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, readdirSync, statSync, mkdirSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'bin', 'advisor-schedule');

function makeHarness(summonBody = 'sleep 60') {
  const dir = mkdtempSync(join(tmpdir(), 'adv-sched-test-'));
  writeFileSync(join(dir, 'summon'), `#!/usr/bin/env bash\n${summonBody}\n`);
  chmodSync(join(dir, 'summon'), 0o755);
  const dest = join(dir, 'advisor-schedule');
  writeFileSync(dest, readFileSync(SCRIPT));
  chmodSync(dest, 0o755);
  return dest;
}

function windowsFor(sid) {
  try {
    const out = execFileSync('tmux', ['list-windows', '-a', '-F', '#{session_name}:#{window_index}:#{window_name}']).toString();
    return out.split('\n').filter((l) => l.endsWith(`:adv-sched-${sid}`));
  } catch {
    return [];
  }
}

function killWindows(sid) {
  for (const line of windowsFor(sid)) {
    const target = line.split(':').slice(0, 2).join(':');
    try { execFileSync('tmux', ['kill-window', '-t', target]); } catch {}
  }
  try { execFileSync('tmux', ['kill-session', '-t', `adv-sched-${sid}`]); } catch {}
}

function run(script, args) {
  try {
    const out = execFileSync(script, args, { encoding: 'utf8' });
    return { code: 0, stdout: out, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? '', stderr: e.stderr?.toString() ?? '' };
  }
}

// Stub rex + tmux on PATH, behaving like real rex: `block ls --json` needs `-s <session>` (else exit 2), an unknown session exits 3.
// Every call is logged and its env dumped; `run` copies the env file from the runs root and, with exec.flag, runs the inner command.
function makeRexStub(blocksJson, processJson = '{"last_exit":null}', opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adv-sched-rex-'));
  const log = join(dir, 'rex.log');
  const tmuxLog = join(dir, 'tmux.log');
  const runsRoot = join(dir, 'runs');
  writeFileSync(join(dir, 'rex'), `#!/usr/bin/env bash
D='${dir}'
TMO=none; if [ "\${1:-}" = "--timeout" ]; then TMO="$2"; shift 2; fi
if [ -d "\${ADVISOR_REX_LOCK_DIR:-$HOME/.advisor/advisor-rex-lock}" ]; then echo "locked $TMO" >> "$D/tmo.log"; else echo "free $TMO" >> "$D/tmo.log"; fi
echo "$*" >> "$D/rex.log"
env > "$D/env.$$.$RANDOM"
case " $* " in
  *" run "*)
    for f in "$ADVISOR_RUNS_ROOT"/*/sched-env.*; do [ -f "$f" ] && cp -p "$f" "$D/envfile.copy"; done
    if [ -e "$D/exec.flag" ]; then REX_BLOCK=block:me bash -c "\${!#}" >> "$D/inner.out" 2>&1; fi
    if [ -e "$D/stateful.flag" ]; then lbl=""; prev=""; for a in "$@"; do [ "$prev" = "--label" ] && lbl="$a"; prev="$a"; done; printf '{"blocks":[{"block_id":"block:new","label":"%s"}]}' "$lbl" > "$D/blocks.json"; fi
    echo '{"window_id":"window:w","block_ids":["block:new"],"revision":1}' ;;
  *" block ls "*)
    if [ -e "$D/blockls.fail" ]; then echo 'Error: boom' >&2; exit 4; fi
    case " $* " in *" -s "*) ;; *) echo 'Error: rex block ls --json requires one session. Pass -s SESSION' >&2; exit 2 ;; esac
    if [ -e "$D/stateful.flag" ]; then sleep 0.5; fi
    case " $* " in *" -s session:abc "*) cat "$D/blocks.json" ;; *) echo 'Error: session not found' >&2; exit 3 ;; esac ;;
  *" block call "*) cat "$D/process.json" ;;
  *" block close "*) echo '{}' ;;
  *" ls --json "*)
    if [ -e "$D/ls.fail" ]; then echo 'Error: boom' >&2; exit 4; fi
    cat "$D/sessions.json" ;;
  *" new "*)
    if [ -f "\${ADVISOR_REX_LOCK_DIR:-$HOME/.advisor/advisor-rex-lock}/pid" ]; then echo locked >> "$D/new.lock"; fi
    echo '{"session_id":"session:new"}' ;;
  *) echo '{}' ;;
esac
`);
  chmodSync(join(dir, 'rex'), 0o755);
  writeFileSync(join(dir, 'tmux'), `#!/usr/bin/env bash\necho "$*" >> '${tmuxLog}'\nexit 1\n`);
  chmodSync(join(dir, 'tmux'), 0o755);
  writeFileSync(join(dir, 'blocks.json'), JSON.stringify({ blocks: JSON.parse(blocksJson) }));
  writeFileSync(join(dir, 'process.json'), processJson);
  writeFileSync(join(dir, 'sessions.json'), opts.sessions ?? '[{"session_id":"session:abc","label":"advisor"}]');
  if (opts.rawBlocks) writeFileSync(join(dir, 'blocks.json'), opts.rawBlocks);
  if (opts.blockLsFail) writeFileSync(join(dir, 'blockls.fail'), '');
  if (opts.lsFail) writeFileSync(join(dir, 'ls.fail'), '');
  if (opts.exec) writeFileSync(join(dir, 'exec.flag'), '');
  if (opts.stateful) writeFileSync(join(dir, 'stateful.flag'), '');
  const read = (f) => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return {
    dir,
    env: { ADVISOR_BACKEND: 'rex', ADVISOR_REX_BIN: join(dir, 'rex'), ADVISOR_RUNS_ROOT: runsRoot, ADVISOR_REX_LOCK_DIR: join(dir, 'lock'), PATH: `${dir}:${process.env.PATH}` },
    rexCalls: () => read(log),
    tmuxCalls: () => read(tmuxLog),
    callEnvs: () => readdirSync(dir).filter((f) => f.startsWith('env.')).map((f) => readFileSync(join(dir, f), 'utf8')),
    newLocked: () => read(join(dir, 'new.lock')).length,
    tmoLog: () => read(join(dir, 'tmo.log')),
  };
}

function runRex(script, args, env) {
  const r = spawnSync(script, args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('advisor-schedule rex backend dedup', () => {
  const sid = `rexdedup${Date.now()}`;
  const blocks = JSON.stringify([{ block_id: 'block:old', label: `sched-${sid}` }, { block_id: 'block:other', label: 'coder-x' }]);

  test('no existing block: starts one in session advisor with label sched-<sid>, never touches tmux', () => {
    const rex = makeRexStub('[]');
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't1'], rex.env);
    expect(r.code).toBe(0);
    const run = rex.rexCalls().find((c) => c.startsWith('run '));
    expect(run).toContain('-s session:abc');
    expect(run).toContain(`--label sched-${sid}`);
    expect(run).toContain('--keep-open');
    expect(run).toContain('--focus=false');
    expect(rex.tmuxCalls()).toEqual([]);
  });

  test('B1: existing sched-<sid> block: refuses without --replace, looks it up with block ls -s <session>, starts nothing', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't2'], rex.env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/already exists/);
    const calls = rex.rexCalls();
    expect(calls.some((c) => c.includes('block ls') && c.includes('-s session:abc') && c.includes('--json'))).toBe(true);
    expect(calls.some((c) => c.includes(' block close ') || c.startsWith('block close') || c.startsWith('run '))).toBe(false);
    expect(rex.tmuxCalls()).toEqual([]);
  });

  test('B1: --replace closes the existing block then starts a fresh one', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3', '--replace'], rex.env);
    expect(r.code).toBe(0);
    const calls = rex.rexCalls();
    const close = calls.findIndex((c) => c.endsWith('block close block:old'));
    const run = calls.findIndex((c) => c.startsWith('run '));
    expect(close).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(close);
    expect(rex.tmuxCalls()).toEqual([]);
  });

  test('B1: no advisor session means no block: block ls is not called, a session is created and used', () => {
    const rex = makeRexStub(blocks, undefined, { sessions: '[]' });
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3b'], rex.env);
    expect(r.code).toBe(0);
    const calls = rex.rexCalls();
    expect(calls.some((c) => c.includes('block ls'))).toBe(false);
    expect(calls.find((c) => c.startsWith('run '))).toContain('-s session:new');
  });

  test('B1: block ls failure fails closed: exit 1, message with rex exit, no run call', () => {
    const rex = makeRexStub(blocks, undefined, { blockLsFail: true });
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3c'], rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`advisor-schedule: cannot verify existing loop for sid ${sid} (rex exit 4)`);
    expect(rex.rexCalls().some((c) => c.startsWith('run '))).toBe(false);
  });

  test('B1: ls failure fails closed too', () => {
    const rex = makeRexStub(blocks, undefined, { lsFail: true });
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3d'], rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`cannot verify existing loop for sid ${sid} (rex exit 4)`);
    expect(rex.rexCalls().some((c) => c.startsWith('run '))).toBe(false);
  });

  test('M2: no rex CLI call carries the claude-in-claude env; only ls/new/run may autostart', () => {
    const rex = makeRexStub(blocks);
    const scrubbed = { CLAUDECODE: '1', TMUX: 'x', TMUX_PANE: '%1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CODE_CHILD_SESSION: 'c', CLAUDE_CODE_ENTRYPOINT: 'e', SSE_PORT: '2', CHILD_SESSION: '3', ENTRYPOINT: '4' };
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3e', '--replace'], { ...rex.env, ...scrubbed });
    expect(r.code).toBe(0);
    const envs = rex.callEnvs();
    expect(envs.length).toBeGreaterThanOrEqual(5);
    for (const e of envs) {
      for (const k of Object.keys(scrubbed)) expect(e).not.toMatch(new RegExp(`^${k}=`, 'm'));
    }
    const calls = rex.rexCalls();
    expect(calls.length).toBe(envs.length);
    for (const c of calls) {
      const mayStart = / ?(ls --json|new |run )/.test(c) && !c.startsWith('block ');
      if (!mayStart) expect(c).toContain('--autostart=false');
      else expect(c).not.toContain('--autostart=false');
    }
  });

  test('m3: no ADVISOR_ value in the argv of run; a multi-line value round-trips through a 0600 env file', () => {
    const rex = makeRexStub('[]');
    const multi = "line1\nline2 'q' $HOME \"dq\"";
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3f'], { ...rex.env, ADVISOR_X_SECRET: 's3cr3t-value', ADVISOR_X_MULTI: multi });
    expect(r.code).toBe(0);
    const run = rex.rexCalls().find((c) => c.startsWith('run '));
    expect(run).not.toContain('s3cr3t-value');
    expect(run).not.toContain('line1');
    expect(run).not.toContain(rex.env.PATH);
    expect(run).toContain('exit 97');
    const copy = join(rex.dir, 'envfile.copy');
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    const got = execFileSync('bash', ['-c', '. "$1"; printf %s "$ADVISOR_X_MULTI"; printf "\\0%s" "$ADVISOR_X_SECRET" "$PATH"', '_', copy], { encoding: 'utf8', env: { PATH: process.env.PATH } }).split('\0');
    expect(got[0]).toBe(multi);
    expect(got[1]).toBe('s3cr3t-value');
    expect(got[2]).toBe(rex.env.PATH);
  });

  test('m3: a relative ADVISOR_REX_BIN falls back to tmux with a stderr note, rex is never called', () => {
    const rex = makeRexStub('[]');
    const r = runRex(makeHarness(), ['--sid', `m3rel${Date.now()}`, '--interval', '60s', '--task', 't3g'], { ...rex.env, ADVISOR_REX_BIN: 'rex', ADVISOR_DRY_RUN: '1' });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/ADVISOR_REX_BIN.*absolute/);
    expect(r.stdout).not.toContain('rex:');
    expect(rex.rexCalls()).toEqual([]);
  });

  test('m3: the sid is rejected when it could escape the runs dir', () => {
    const rex = makeRexStub('[]');
    const r = runRex(makeHarness(), ['--sid', '../evil', '--interval', '60s', '--task', 't3h'], rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/invalid --sid/);
    expect(rex.rexCalls().some((c) => c.startsWith('run '))).toBe(false);
  });

  test('m4: the refusal names the block id and the real stop command', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't4a'], rex.env);
    expect(r.stderr).toContain(`a loop for sid ${sid} already exists (rex block block:old) - pass --replace, or stop it with: ${rex.env.ADVISOR_REX_BIN} block close block:old`);
  });

  test('m4: with ADVISOR_REX_SERVER the stop command addresses that server', () => {
    const rex = makeRexStub(blocks);
    const env = { ...rex.env, ADVISOR_REX_SERVER: '/tmp/adv-sched-test.sock' };
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't4s'], env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`stop it with: ${rex.env.ADVISOR_REX_BIN} --autostart=false -S /tmp/adv-sched-test.sock block close block:old`);
  });

  test('m4: --once under rex closes its own block after a successful run', () => {
    const rex = makeRexStub('[]', undefined, { exec: true });
    const r = runRex(makeHarness('exit 0'), ['--sid', sid, '--interval', '60s', '--task', 't4b', '--once'], { ...rex.env, CLAUDECODE: '1' });
    expect(r.code).toBe(0);
    expect(rex.rexCalls()).toContain('--autostart=false block close block:me');
    expect(rex.callEnvs().every((e) => !/^CLAUDECODE=/m.test(e))).toBe(true);
  });

  test('m4: --once leaves its block for inspection when the run fails', () => {
    const rex = makeRexStub('[]', undefined, { exec: true });
    const r = runRex(makeHarness('exit 1'), ['--sid', sid, '--interval', '60s', '--task', 't4c', '--once'], rex.env);
    expect(r.code).toBe(0);
    expect(rex.rexCalls().some((c) => c.endsWith('block close block:me'))).toBe(false);
  });

  test('lock: session creation holds the shared lock dir, releases it, and breaks a stale one', () => {
    const rex = makeRexStub('[]', undefined, { sessions: '[]' });
    mkdirSync(rex.env.ADVISOR_REX_LOCK_DIR);
    writeFileSync(join(rex.env.ADVISOR_REX_LOCK_DIR, 'pid'), '99999999\n');
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't4d'], rex.env);
    expect(r.code).toBe(0);
    expect(rex.newLocked()).toBe(1);
    expect(existsSync(rex.env.ADVISOR_REX_LOCK_DIR)).toBe(false);
  });

  test('lock: two concurrent schedules for one sid start exactly one loop', async () => {
    const rex = makeRexStub('[]', undefined, { stateful: true });
    const script = makeHarness();
    const go = () => new Promise((resolve) => {
      const c = spawn(script, ['--sid', sid, '--interval', '60s', '--task', 't4e'], { env: { ...process.env, ...rex.env }, stdio: 'ignore' });
      c.on('close', (code) => resolve(code));
    });
    const codes = await Promise.all([go(), go()]);
    expect(codes.sort()).toEqual([0, 1]);
    expect(rex.rexCalls().filter((c) => c.includes(' run ') || c.startsWith('run ')).length).toBe(1);
    expect(existsSync(rex.env.ADVISOR_REX_LOCK_DIR)).toBe(false);
  });
});

function runAsync(script, args, env) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stderr = '';
    const c = spawn(script, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (code) => resolve({ code, stderr, ms: Date.now() - t0 }));
  });
}

describe('advisor-schedule rex lock protocol v2 (review-3)', () => {
  const sid = `rexlock${Date.now()}`;
  const args = (t) => ['--sid', sid, '--interval', '60s', '--task', t];
  const blocks = JSON.stringify([{ block_id: 'block:old', label: `sched-${sid}` }]);
  const old = Date.now() / 1000 - 60;

  test('M1+m5: a live foreign pid (pid 1, EPERM) is never broken; a busy breaker mutex is honoured without spinning', async () => {
    const live = makeRexStub('[]', undefined, { sessions: '[]' });
    const L1 = live.env.ADVISOR_REX_LOCK_DIR;
    mkdirSync(L1);
    writeFileSync(join(L1, 'pid'), '1\n');
    const busy = makeRexStub('[]', undefined, { sessions: '[]' });
    const L2 = busy.env.ADVISOR_REX_LOCK_DIR;
    mkdirSync(L2);
    writeFileSync(join(L2, 'pid'), '99999999\n');
    mkdirSync(`${L2}.break`);
    writeFileSync(join(busy.dir, 'ps'), `#!/bin/sh\necho "$@" >> '${join(busy.dir, 'ps.log')}'\nexit 1\n`);
    chmodSync(join(busy.dir, 'ps'), 0o755);
    const keep = setInterval(() => { try { const n = Date.now() / 1000; utimesSync(`${L2}.break`, n, n); } catch {} }, 1000);
    const [a, b] = await Promise.all([runAsync(makeHarness(), args('l1'), live.env), runAsync(makeHarness(), args('l2'), busy.env)]);
    clearInterval(keep);
    for (const r of [a, b]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/lock busy/);
      expect(r.ms).toBeGreaterThanOrEqual(14000);
      expect(r.ms).toBeLessThan(25000);
    }
    expect(readFileSync(join(L1, 'pid'), 'utf8').trim()).toBe('1');
    expect(readFileSync(join(L2, 'pid'), 'utf8').trim()).toBe('99999999');
    expect(live.rexCalls()).toEqual([]);
    expect(busy.rexCalls()).toEqual([]);
    expect(readFileSync(join(busy.dir, 'ps.log'), 'utf8').split('\n').filter(Boolean).length).toBeLessThan(600);
  }, 45000);

  test('m5: a dead pid is broken, and a dead breaker (L.break older than 10s) is cleared', () => {
    const rex = makeRexStub('[]', undefined, { sessions: '[]' });
    const L = rex.env.ADVISOR_REX_LOCK_DIR;
    mkdirSync(L);
    writeFileSync(join(L, 'pid'), '99999999\n');
    mkdirSync(`${L}.break`);
    utimesSync(`${L}.break`, old, old);
    const r = runRex(makeHarness(), args('l3'), rex.env);
    expect(r.code).toBe(0);
    expect(rex.newLocked()).toBe(1);
    expect(existsSync(L)).toBe(false);
    expect(existsSync(`${L}.break`)).toBe(false);
  });

  test('m12: the default lock dir is $HOME/.advisor/advisor-rex-lock, whatever TMPDIR says', () => {
    const rex = makeRexStub('[]', undefined, { sessions: '[]' });
    const home = mkdtempSync(join(tmpdir(), 'adv-sched-home-'));
    const r = runRex(makeHarness(), args('l4'), { ...rex.env, ADVISOR_REX_LOCK_DIR: '', HOME: home, TMPDIR: mkdtempSync(join(tmpdir(), 'adv-sched-tmp-')) });
    expect(r.code).toBe(0);
    expect(rex.newLocked()).toBe(1);
    expect(existsSync(join(home, '.advisor', 'advisor-rex-lock'))).toBe(false);
  });

  test('M2: every rex call made while the lock is held passes --timeout 3s', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), [...args('l5'), '--replace'], rex.env);
    expect(r.code).toBe(0);
    const held = rex.tmoLog().filter((l) => l.startsWith('locked'));
    expect(held.length).toBeGreaterThanOrEqual(4);
    for (const l of held) expect(l).toBe('locked 3s');
  });

  test('m9: ls output that is not parseable fails closed', () => {
    const rex = makeRexStub(blocks, undefined, { sessions: 'not json' });
    const r = runRex(makeHarness(), args('l6'), rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`cannot verify existing loop for sid ${sid}`);
    expect(rex.rexCalls().some((c) => c.startsWith('run ') || c.startsWith('new '))).toBe(false);
  });

  test('m9: block ls output that is not parseable fails closed', () => {
    const rex = makeRexStub(blocks, undefined, { rawBlocks: '{"blocks":[' });
    const r = runRex(makeHarness(), args('l7'), rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`cannot verify existing loop for sid ${sid}`);
    expect(rex.rexCalls().some((c) => c.startsWith('run '))).toBe(false);
  });

  test('m9: an unparseable process answer for an existing block is not treated as finished', () => {
    const rex = makeRexStub(blocks, 'garbage');
    const r = runRex(makeHarness(), [...args('l8'), '--replace'], rex.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`cannot verify existing loop for sid ${sid}`);
    expect(rex.rexCalls().some((c) => c.endsWith('block close block:old') || c.startsWith('run '))).toBe(false);
  });
});

describe('advisor-schedule per-sid dedup guard', () => {
  const sid = `dedup${Date.now()}`;

  afterEach(() => killWindows(sid));

  test('second call for same sid refuses with nonzero exit', () => {
    const script = makeHarness();
    const first = run(script, ['--sid', sid, '--interval', '60s', '--task', 't1']);
    expect(first.code).toBe(0);
    expect(windowsFor(sid).length).toBe(1);

    const second = run(script, ['--sid', sid, '--interval', '60s', '--task', 't2']);
    expect(second.code).not.toBe(0);
    expect(second.stderr).toMatch(/already exists/);
    expect(second.stderr).toMatch(/tmux kill-/);
    expect(windowsFor(sid).length).toBe(1);
  });

  test('--replace kills the existing loop and starts a fresh one', () => {
    const script = makeHarness();
    run(script, ['--sid', sid, '--interval', '60s', '--task', 't1']);
    expect(windowsFor(sid).length).toBe(1);

    const replaced = run(script, ['--sid', sid, '--interval', '60s', '--task', 't2', '--replace']);
    expect(replaced.code).toBe(0);
    expect(windowsFor(sid).length).toBe(1);
  });

  test('m9: a block with only an id (no block_id) is not matched', () => {
    const rex = makeRexStub(JSON.stringify([{ id: 'block:x', label: `sched-${sid}` }]));
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't4'], rex.env);
    expect(r.code).toBe(0);
    expect(rex.rexCalls().some((c) => c.startsWith('run '))).toBe(true);
  });

  test('m9: a finished loop (last_exit set) is closed silently and a new one starts', () => {
    const sid2 = `rexm9${Date.now()}`;
    const blocks = JSON.stringify([{ block_id: 'block:old', label: `sched-${sid2}` }]);
    const rex = makeRexStub(blocks, '{"last_exit":{"exit_code":0}}');
    const r = runRex(makeHarness(), ['--sid', sid2, '--interval', '60s', '--task', 't5'], rex.env);
    expect(r.code).toBe(0);
    const calls = rex.rexCalls();
    expect(calls.some((c) => c.endsWith('block close block:old'))).toBe(true);
    expect(calls.some((c) => c.startsWith('run '))).toBe(true);
    expect(r.stderr).not.toContain('already exists');
  });
});
