import { describe, test, expect, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'bin', 'advisor-schedule');

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'adv-sched-test-'));
  writeFileSync(join(dir, 'summon'), '#!/usr/bin/env bash\nsleep 60\n');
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

// Stub rex + tmux on PATH: every call is logged; `block ls` replays $STUB_BLOCKS.
function makeRexStub(blocksJson, processJson = '{"last_exit":null}') {
  const dir = mkdtempSync(join(tmpdir(), 'adv-sched-rex-'));
  const log = join(dir, 'rex.log');
  const tmuxLog = join(dir, 'tmux.log');
  writeFileSync(join(dir, 'rex'), `#!/usr/bin/env bash
echo "$*" >> '${log}'
case "$*" in
  *"block ls"*) cat '${join(dir, 'blocks.json')}' ;;
  *"ls --json"*) echo '[{"session_id":"session:abc","label":"advisor"}]' ;;
  *"block call"*) cat '${join(dir, 'process.json')}' ;;
  *) echo '{}' ;;
esac
`);
  chmodSync(join(dir, 'rex'), 0o755);
  writeFileSync(join(dir, 'tmux'), `#!/usr/bin/env bash\necho "$*" >> '${tmuxLog}'\nexit 1\n`);
  chmodSync(join(dir, 'tmux'), 0o755);
  writeFileSync(join(dir, 'blocks.json'), blocksJson);
  writeFileSync(join(dir, 'process.json'), processJson);
  const read = (f) => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return {
    env: { ADVISOR_BACKEND: 'rex', ADVISOR_REX_BIN: join(dir, 'rex'), PATH: `${dir}:${process.env.PATH}` },
    rexCalls: () => read(log),
    tmuxCalls: () => read(tmuxLog),
  };
}

function runRex(script, args, env) {
  try {
    const out = execFileSync(script, args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout: out, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? '', stderr: e.stderr?.toString() ?? '' };
  }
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

  test('existing sched-<sid> block: refuses without --replace, closes nothing, starts nothing', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't2'], rex.env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/already exists/);
    expect(rex.rexCalls().some((c) => c.startsWith('block close') || c.startsWith('run '))).toBe(false);
    expect(rex.tmuxCalls()).toEqual([]);
  });

  test('--replace closes the existing block then starts a fresh one', () => {
    const rex = makeRexStub(blocks);
    const r = runRex(makeHarness(), ['--sid', sid, '--interval', '60s', '--task', 't3', '--replace'], rex.env);
    expect(r.code).toBe(0);
    const calls = rex.rexCalls();
    const close = calls.findIndex((c) => c === 'block close block:old');
    const run = calls.findIndex((c) => c.startsWith('run '));
    expect(close).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(close);
    expect(rex.tmuxCalls()).toEqual([]);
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
    expect(calls.some((c) => c.startsWith('block close') && c.includes('block:old'))).toBe(true);
    expect(calls.some((c) => c.startsWith('run '))).toBe(true);
    expect(r.stderr).not.toContain('already exists');
  });
});
