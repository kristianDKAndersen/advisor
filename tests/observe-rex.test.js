'use strict';

// advisor-observe against a rex runner.json: never judged by tmux paneAlive, block
// gone/exited + no result -> exit 3 "dead", unknown -> keep waiting, probe once per 5 s.
// The runner is a stub (ADVISOR_REX_RUNNER) that prints $STUB_STATE and logs each call.

const { test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const OBS = path.resolve(__dirname, '..', 'bin', 'advisor-observe');

function setup(sid, { state, result, runner } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-rex-'));
  const runDir = path.join(root, sid);
  const channelDir = path.join(runDir, 'channel');
  fs.mkdirSync(channelDir, { recursive: true });
  fs.writeFileSync(path.join(channelDir, 'inbox.jsonl'), '');
  fs.writeFileSync(path.join(channelDir, 'outbox.jsonl'),
    result ? JSON.stringify({ seq: 1, type: 'result', body: '{"verdict":"complete"}', from: 'w' }) + '\n' : '');
  // pane_id points at a tmux pane that does not exist: a tmux judgement would say dead.
  fs.writeFileSync(path.join(runDir, 'runner.json'),
    JSON.stringify({ backend: 'rex', pid: process.pid, block_id: 'block:x', pane_id: '%999', ...runner }));
  const stub = path.join(root, 'stub-rex-runner.js');
  const log = path.join(root, 'stub.log');
  fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\n`
    + `process.stdout.write(process.env.STUB_STATE + '\\n');\n`);
  return { root, stub, log, state };
}

function runObs(s, sid, extraArgs) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn('node', [OBS, sid, '--nudge-after', '0', '--stall-exit', '0', ...extraArgs], {
      env: {
        ...process.env, ADVISOR_RUNS_ROOT: s.root, HOME: s.root, ADVISOR_OBSERVE_TMUX_SOCKET: 'obs-rex-none',
        ADVISOR_REX_RUNNER: s.stub, STUB_STATE: s.state,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      const lines = out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      resolve({ code, lines, ms: Date.now() - t0, exit: lines.filter((l) => l.type === 'observe_exit').pop() });
    });
  });
}

const calls = (s) => { try { return fs.readFileSync(s.log, 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };

test('block gone and no result -> dead (exit 3) within one probe interval', async () => {
  const s = setup('sid-gone', { state: 'gone' });
  const r = await runObs(s, 'sid-gone', ['--max-wait', '12']);
  expect(r.exit).toMatchObject({ code: 3, reason: 'dead' });
  expect(r.code).toBe(3);
  expect(r.ms).toBeLessThan(5500);
  expect(calls(s)[0]).toBe('--block-state --sid sid-gone');
}, 15000);

test('block exited and no result -> dead', async () => {
  const s = setup('sid-exited', { state: 'exited' });
  const r = await runObs(s, 'sid-exited', ['--max-wait', '12']);
  expect(r.exit).toMatchObject({ code: 3, reason: 'dead' });
}, 15000);

test('block gone but result already in outbox -> normal result exit, not dead', async () => {
  const s = setup('sid-res', { state: 'gone', result: true });
  const r = await runObs(s, 'sid-res', ['--max-wait', '6']);
  expect(r.exit).toMatchObject({ code: 0, reason: 'result' });
}, 15000);

test('unknown (server unreachable) never produces dead', async () => {
  const s = setup('sid-unk', { state: 'unknown' });
  const r = await runObs(s, 'sid-unk', ['--max-wait', '3']);
  expect(r.exit).toMatchObject({ code: 2, reason: 'timeout' });
  expect(calls(s).length).toBeGreaterThanOrEqual(1);
}, 15000);

test('alive -> keeps waiting; rex runner is not judged by tmux paneAlive (silent -> busy, not dead)', async () => {
  const s = setup('sid-busy', { state: 'alive' });
  const r = await runObs(s, 'sid-busy', ['--max-wait', '2.5', '--stall-exit', '1']);
  expect(r.lines.some((l) => l.type === 'busy')).toBe(true);
  expect(r.exit.reason).not.toBe('dead');
}, 15000);

test('rex runner with dead pid -> dead on stall-exit', async () => {
  const s = setup('sid-deadpid', { state: 'alive', runner: { pid: 2 ** 22 + 12345 } });
  const r = await runObs(s, 'sid-deadpid', ['--max-wait', '4', '--stall-exit', '1']);
  expect(r.exit).toMatchObject({ code: 3, reason: 'dead' });
}, 15000);

test('probe runs at most once per 5 s per sid', async () => {
  const s = setup('sid-rate', { state: 'alive' });
  const r = await runObs(s, 'sid-rate', ['--max-wait', '7', '--poll', '200']);
  expect(r.exit.reason).toBe('timeout');
  expect(calls(s).length).toBeGreaterThanOrEqual(1);
  expect(calls(s).length).toBeLessThanOrEqual(2);
}, 20000);
