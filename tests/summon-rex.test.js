// Pins bin/summon rex dispatch: backend 'rex' routes META to the runner (ADVISOR_REX_RUNNER stub)
// with no tmux/osascript; herdr gate wins over rex; an explicit tmux backend keeps the tmux path.
import { test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const SUMMON = path.join(ROOT, 'bin/summon');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'adv-rex-summon-'));
const RUNS = path.join(TMP, 'runs');
const HOME_TMP = path.join(TMP, 'home');
const BIN = path.join(TMP, 'bin');
const CALLS = path.join(TMP, 'calls.log');
const RUNNER_LOG = path.join(TMP, 'runner.log');
fs.mkdirSync(RUNS, { recursive: true });
fs.mkdirSync(HOME_TMP, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

for (const name of ['tmux', 'osascript', 'curl', 'open']) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\necho "${name} $*" >> "${CALLS}"\nexit 0\n`, { mode: 0o755 });
}
const STUB_RUNNER = path.join(TMP, 'stub-rex-runner.js');
fs.writeFileSync(STUB_RUNNER, `const fs=require('fs');
const input=fs.readFileSync(0,'utf8');
fs.appendFileSync(${JSON.stringify(RUNNER_LOG)}, JSON.stringify({argv:process.argv.slice(2),stdin:input})+'\\n');
if (process.env.STUB_RUNNER_MARK) { const p=require('path'); const m=JSON.parse(input); const dir=p.dirname((m.sessions?m.sessions[0]:m).launchScript); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(p.join(dir,'backend'),'rex\\n'); }
if (process.env.STUB_RUNNER_EXIT) { process.stderr.write('stub runner boom\\n'); process.exit(Number(process.env.STUB_RUNNER_EXIT)); }
`);

function run(extraArgs, envOver = {}) {
  fs.rmSync(CALLS, { force: true });
  fs.rmSync(RUNNER_LOG, { force: true });
  const sid = `test-rex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const env = { ...process.env, PATH: `${BIN}:${process.env.PATH}`, ADVISOR_RUNS_ROOT: RUNS, HOME: HOME_TMP,
    ADVISOR_REX_RUNNER: STUB_RUNNER, ADVISOR_TMUX_MULTIPLEX: '', ADVISOR_DEFAULT_TUI: '' };
  for (const k of ['ADVISOR_HERDR', 'HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'STUB_RUNNER_EXIT', 'STUB_RUNNER_MARK', 'ADVISOR_NO_TIMELINE']) delete env[k];
  Object.assign(env, envOver);
  const r = spawnSync('bash', [SUMMON, '--agent', 'researcher', '--task', 'rex dispatch test - ignore', '--goal', 'test', '--sid', sid, ...extraArgs], { encoding: 'utf8', env, timeout: 60000 });
  const calls = fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean) : [];
  const runner = fs.existsSync(RUNNER_LOG) ? fs.readFileSync(RUNNER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { r, calls, runner, sid };
}
const REX = { ADVISOR_BACKEND: 'rex' };
const metaOf = (stdout) => JSON.parse(stdout.slice(stdout.indexOf('{')));
const noTmux = (calls) => calls.filter((c) => /^(tmux|osascript)\b/.test(c));

test('R1: rex backend -> runner gets --launch-from-meta, agent, timeout-ms, META on stdin; stdout ends with META; no tmux/osascript', () => {
  const { r, calls, runner } = run(['--no-timeline', '--timeout-sec', '120'], REX);
  expect(r.status).toBe(0);
  expect(runner.length).toBe(1);
  expect(runner[0].argv).toEqual(['--launch-from-meta', '--agent', 'researcher', '--timeout-ms', '120000']);
  const meta = JSON.parse(runner[0].stdin);
  expect(typeof meta.launchScript).toBe('string');
  expect(metaOf(r.stdout)).toEqual(meta);
  expect(noTmux(calls)).toEqual([]);
});

test('R3: ensemble META reaches the runner with every session', () => {
  const { r, calls, runner } = run(['--no-timeline', '--ensemble', '2'], REX);
  expect(r.status).toBe(0);
  const meta = JSON.parse(runner[0].stdin);
  expect(meta.batch).toBe(true);
  expect(meta.sessions.length).toBe(2);
  expect(noTmux(calls)).toEqual([]);
});

test('R4b: runner exit 1 (workers already spawned) does not fall back to tmux', () => {
  const { r, runner, sid } = run(['--no-timeline'], { ...REX, STUB_RUNNER_EXIT: '1', STUB_RUNNER_MARK: '1' });
  expect(runner.length).toBe(1);
  expect(r.stderr).toContain(`[summon] rex launch failed after spawning workers for sid=${sid} (exit 1)`);
  expect(r.stderr).not.toContain('falling back to tmux');
  expect(r.status).toBe(1);
});

test('R4c (m10): runner exit 1 with no backend marker (died before spawning) falls back to tmux', () => {
  const { r, runner } = run(['--no-timeline'], { ...REX, STUB_RUNNER_EXIT: '1' });
  expect(runner.length).toBe(1);
  expect(r.stderr).toContain('[summon] rex launch failed (exit 1), nothing spawned; falling back to tmux');
  expect(r.stderr).not.toContain('after spawning workers');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('"launchScript"');
});

test('R4 (M1): runner exit 3 (nothing spawned) falls back to tmux: message on stderr, exit 0, META on stdout', () => {
  const { r, runner, sid } = run(['--no-timeline'], { ...REX, STUB_RUNNER_EXIT: '3' });
  expect(runner.length).toBe(1);
  expect(r.stderr).toContain(`[summon] rex launch failed for sid=${sid}, falling back to tmux (set ADVISOR_BACKEND=tmux to skip rex)`);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('"launchScript"');
});

test('R5: without --no-timeline the rex path still runs the timeline autostart probe', () => {
  const { r, calls, runner } = run([], { ...REX, ADVISOR_TIMELINE_PORT: '1' });
  expect(r.status).toBe(0);
  expect(runner.length).toBe(1);
  expect(calls.some((c) => c.startsWith('curl '))).toBe(true);
});

test('R6: ADVISOR_BACKEND=tmux -> legacy tmux path, rex runner not called', () => {
  const { r, calls, runner } = run(['--no-timeline', '--tui'], { ADVISOR_BACKEND: 'tmux', ADVISOR_TMUX_MULTIPLEX: '1' });
  expect(r.status).toBe(0);
  expect(runner).toEqual([]);
  expect(calls.some((c) => c.startsWith('tmux '))).toBe(true);
});

test('R7: herdr gate wins over ADVISOR_BACKEND=rex, rex runner not called', () => {
  const herdrStub = path.join(TMP, 'stub-herdr-runner.js');
  fs.writeFileSync(herdrStub, '');
  const { r, runner } = run(['--no-timeline'], { ...REX, ADVISOR_HERDR: '1', HERDR_ENV: '1', ADVISOR_HERDR_RUNNER: herdrStub });
  expect(r.status).toBe(0);
  expect(runner).toEqual([]);
});

// Legacy tmux paths spawn background runners that log late: keep these last so they cannot leak into other tests' call logs.
test('R2 (m2): tiled --tui (ADVISOR_TMUX_MULTIPLEX=1, supervised like headless) runs in rex', () => {
  const { r, runner } = run(['--no-timeline', '--tui'], { ...REX, ADVISOR_TMUX_MULTIPLEX: '1' });
  expect(r.status).toBe(0);
  expect(runner.length).toBe(1);
});

test('R2b (m2): ADVISOR_DEFAULT_TUI=1 with multiplex runs in rex', () => {
  const { runner } = run(['--no-timeline'], { ...REX, ADVISOR_DEFAULT_TUI: '1', ADVISOR_TMUX_MULTIPLEX: '1' });
  expect(runner.length).toBe(1);
});

test('R2c (m2): interactive --tui without multiplex (unsupervised Terminal tab) never takes rex', () => {
  const { runner } = run(['--no-timeline', '--tui'], { ...REX, ADVISOR_TMUX_MULTIPLEX: '' });
  expect(runner).toEqual([]);
});

test('R8 (M1): with a resolvable rex and no explicit backend, ADVISOR_TMUX_MULTIPLEX=1 still uses rex; ADVISOR_TMUX=1 uses tmux', () => {
  const fakeRex = path.join(TMP, 'rex');
  fs.writeFileSync(fakeRex, '#!/bin/sh\n', { mode: 0o755 });
  const viaRex = run(['--no-timeline'], { ADVISOR_BACKEND: '', ADVISOR_REX_BIN: fakeRex, ADVISOR_TMUX_MULTIPLEX: '1' });
  expect(viaRex.runner.length).toBe(1);
  const viaTmux = run(['--no-timeline'], { ADVISOR_BACKEND: '', ADVISOR_REX_BIN: fakeRex, ADVISOR_TMUX: '1' });
  expect(viaTmux.runner).toEqual([]);
});
