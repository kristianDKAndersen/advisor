// bin/close-worker-tab and bin/close-tab rex branches: the REAL scripts against a stub runner
// (ADVISOR_REX_RUNNER) that records argv and env. No rex binary and no server needed.
import { test, expect } from 'bun:test';
import { spawnSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const CLOSE_WORKER_TAB = path.join(ROOT, 'bin', 'close-worker-tab');
const CLOSE_TAB = path.join(ROOT, 'bin', 'close-tab');

function setup(sid) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cwt-rex-'));
  const runDir = path.join(home, '.advisor', 'runs', sid);
  fs.mkdirSync(runDir, { recursive: true });
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir);
  const tmuxLog = path.join(home, 'tmux-calls.log');
  fs.writeFileSync(path.join(binDir, 'tmux'), `#!/bin/sh\necho "$@" >> "${tmuxLog}"\nexit 1\n`, { mode: 0o755 });
  const runnerLog = path.join(home, 'runner.log');
  const stub = path.join(home, 'stub-rex-runner.js');
  fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(runnerLog)}, JSON.stringify({argv:process.argv.slice(2),runs:process.env.ADVISOR_RUNS_ROOT||null})+'\\n');\n`);
  return { home, runDir, binDir, tmuxLog, runnerLog, stub };
}
const envFor = (s, extra = {}) => {
  const env = { ...process.env, HOME: s.home, PATH: `${s.binDir}:${process.env.PATH}`, ADVISOR_SKIP_WORKTREE_CLEANUP: '1', ADVISOR_REX_RUNNER: s.stub, ...extra };
  for (const k of ['ADVISOR_HERDR', 'HERDR_ENV', 'HERDR_PANE_ID', 'ADVISOR_TMUX_MULTIPLEX', 'REX_BLOCK', 'ADVISOR_SID', 'ADVISOR_RUNS_ROOT']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
};
const calls = (s) => (fs.existsSync(s.runnerLog) ? fs.readFileSync(s.runnerLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const cleanup = (s) => fs.rmSync(s.home, { recursive: true, force: true });

test('close-worker-tab: rex marker -> runner --close --sid, runs root passed, no tmux', () => {
  const sid = `cwt-r-marker-${Date.now()}`;
  const s = setup(sid);
  try {
    fs.writeFileSync(path.join(s.runDir, 'backend'), 'rex\n');
    const r = spawnSync('bash', [CLOSE_WORKER_TAB, sid], { env: envFor(s), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    expect(calls(s)).toEqual([{ argv: ['--close', '--sid', sid], runs: path.join(s.home, '.advisor', 'runs') }]);
    expect(fs.existsSync(s.tmuxLog)).toBe(false);
  } finally { cleanup(s); }
});

test('close-worker-tab: rex reaps only a runner whose argv names the sid', async () => {
  const sid = `cwt-r-reap-${Date.now()}`;
  const s = setup(sid);
  const mine = spawn('node', ['-e', 'setInterval(() => {}, 100000)', 'rex-runner.js', '--run', '--sid', sid, '--agent', 'coder'], { stdio: 'ignore' });
  const other = spawn('node', ['-e', 'setInterval(() => {}, 100000)', 'rex-runner.js', '--run', '--sid', `${sid}-x`, '--agent', 'coder'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(s.runDir, 'backend'), 'rex\n');
    fs.writeFileSync(path.join(s.runDir, 'runner.json'), JSON.stringify({ pid: mine.pid, backend: 'rex' }));
    const r = spawnSync('bash', [CLOSE_WORKER_TAB, sid], { env: envFor(s), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    await new Promise((res) => setTimeout(res, 500));
    expect(mine.exitCode !== null || mine.signalCode !== null).toBe(true);
    fs.writeFileSync(path.join(s.runDir, 'runner.json'), JSON.stringify({ pid: other.pid, backend: 'rex' }));
    spawnSync('bash', [CLOSE_WORKER_TAB, sid], { env: envFor(s), encoding: 'utf8', timeout: 25000 });
    await new Promise((res) => setTimeout(res, 300));
    expect(other.exitCode === null && other.signalCode === null).toBe(true);
  } finally {
    for (const c of [mine, other]) { try { process.kill(c.pid, 'SIGKILL'); } catch (_) {} }
    cleanup(s);
  }
});

test('close-worker-tab: rex mode still reaches worktree cleanup (no tty.txt needed)', () => {
  const sid = `cwt-r-wt-${Date.now()}`;
  const s = setup(sid);
  try {
    fs.mkdirSync(path.join(s.runDir, 'workspace'));
    fs.writeFileSync(path.join(s.runDir, 'backend'), 'rex\n');
    const r = spawnSync('bash', [CLOSE_WORKER_TAB, sid], { env: envFor(s, { ADVISOR_SKIP_WORKTREE_CLEANUP: '' }), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    const trace = fs.readFileSync(path.join(s.home, '.advisor', 'state', 'tab-close-trace.log'), 'utf8');
    expect(trace).toContain('action=rex-close');
    expect(trace).toContain('action=worktree-remove');
  } finally { cleanup(s); }
});

test('close-worker-tab: run dir without rex marker keeps the tmux path, rex runner not called', () => {
  const sid = `cwt-r-tmux-${Date.now()}`;
  const s = setup(sid);
  try {
    const r = spawnSync('bash', [CLOSE_WORKER_TAB, sid], { env: envFor(s), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    expect(calls(s)).toEqual([]);
    expect(fs.existsSync(s.tmuxLog)).toBe(true);
  } finally { cleanup(s); }
});

test('close-tab: REX_BLOCK + ADVISOR_SID + rex marker -> runner --close-self', () => {
  const sid = `ct-r-self-${Date.now()}`;
  const s = setup(sid);
  try {
    fs.writeFileSync(path.join(s.runDir, 'backend'), 'rex\n');
    const r = spawnSync('bash', [CLOSE_TAB], { env: envFor(s, { REX_BLOCK: 'block:abc', ADVISOR_SID: sid, ADVISOR_RUNS_ROOT: path.join(s.home, '.advisor', 'runs') }), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    expect(calls(s).map((c) => c.argv)).toEqual([['--close-self']]);
    expect(fs.existsSync(s.tmuxLog)).toBe(false);
  } finally { cleanup(s); }
});

test('close-tab: REX_BLOCK set but marker is not rex -> runner not called', () => {
  const sid = `ct-r-nomarker-${Date.now()}`;
  const s = setup(sid);
  try {
    const r = spawnSync('bash', [CLOSE_TAB], { env: envFor(s, { REX_BLOCK: 'block:abc', ADVISOR_SID: sid, ADVISOR_RUNS_ROOT: path.join(s.home, '.advisor', 'runs') }), encoding: 'utf8', timeout: 25000 });
    expect(r.status).toBe(0);
    expect(calls(s)).toEqual([]);
  } finally { cleanup(s); }
});
