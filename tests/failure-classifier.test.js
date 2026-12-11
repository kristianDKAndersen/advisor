// tests/failure-classifier.test.js
const { test, expect, describe } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifySessionDir, classifyPaneDeath } = require('../lib/failure-classifier');

function makeSessionDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'failure-classifier-'));
}

function writeOutbox(dir, lines) {
  fs.mkdirSync(path.join(dir, 'channel'), { recursive: true });
  const body = lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : '');
  fs.writeFileSync(path.join(dir, 'channel', 'outbox.jsonl'), body);
}

function writeTmuxLog(dir, content) {
  fs.writeFileSync(path.join(dir, 'tmux-runner.log'), content);
}

describe('classifySessionDir', () => {
  test('TRANSIENT pane-death: tmux infra race in tmux-runner.log', () => {
    const dir = makeSessionDir();
    writeTmuxLog(dir, 'some boot lines\nCommand failed: tmux pipe-pane -t %3\nmore lines\n');
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=pane-died', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/tmux-runner\.log/);
    expect(v.evidence).toMatch(/Command failed/);
  });

  test('DETERMINISTIC pane-death: exit_code=137 (SIGKILL/OOM)', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=137, signal=SIGKILL); reason=pane-died', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/exit_code=137/);
  });

  test('exit_code=143 (SIGTERM) is resolved by accompanying reason, not treated as a bare crash', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=143); reason=timeout', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
  });

  test('hit-timeout: reason=timeout in outbox', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=timeout', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/reason=timeout/);
  });

  test('hit-timeout: tmux-runner.log spawnHeadless timeout marker, no outbox result', () => {
    const dir = makeSessionDir();
    writeTmuxLog(dir, 'booting\nspawnHeadless timed out after 300000ms (sid=abc, pane=%1, reason=timeout)\n');
    writeOutbox(dir, [
      { seq: 1, type: 'progress', from: 'coder', body: 'working on it' },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/spawnHeadless timed out after/);
  });

  test('launch-death: outbox is zero bytes', () => {
    const dir = makeSessionDir();
    fs.mkdirSync(path.join(dir, 'channel'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'channel', 'outbox.jsonl'), '');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(false);
  });

  test('launch-death: outbox missing entirely', () => {
    const dir = makeSessionDir();
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(false);
    expect(v.evidence).toBeTruthy();
  });

  test('launch-death: tmux infra race with no outbox at all is transient', () => {
    const dir = makeSessionDir();
    writeTmuxLog(dir, 'Command failed: tmux new-session -d -s foo\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed/);
  });

  test('api-stall: progress message present, no result, no timeout/pane-died markers', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'progress', from: 'coder', body: 'Understood, starting work' },
      { seq: 2, type: 'question', from: 'coder', body: 'Which branch should I use?' },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('api-stall');
    expect(v.transient).toBe(false);
  });

  test('clean-result: genuine result verdict=complete', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'progress', from: 'coder', body: 'starting' },
      { seq: 2, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied all fixes', verdict: 'complete', paths: ['/x/changes.md'] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('clean-result: genuine result verdict=partial', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied 3/5 fixes', verdict: 'partial', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('blocked: genuine worker-authored result verdict=blocked', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'progress', from: 'coder', body: 'starting' },
      { seq: 2, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Cannot satisfy spec assertion X', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('blocked');
    expect(v.transient).toBe(null);
  });

  test('genuine result arriving after a racey synthetic no-op-success marker wins (last-result semantics)', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=no-op-success', verdict: 'blocked', paths: [] }) },
      { seq: 2, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied all fixes', verdict: 'complete', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('REGRESSION: string body (real on-disk shape) with reason=timeout classifies hit-timeout, not clean-result', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=timeout', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
  });

  test('REGRESSION: string body carrying reason=pane-died with exit_code=137 classifies deterministic pane-death', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=137, signal=SIGKILL); reason=pane-died', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
  });

  test('REGRESSION: genuine worker result with string body and verdict=blocked classifies blocked, not clean-result', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Cannot satisfy spec assertion X', verdict: 'blocked', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('blocked');
    expect(v.transient).toBe(null);
  });

  test('REGRESSION: genuine worker result with string body and verdict=complete classifies clean-result', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied all fixes', verdict: 'complete', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('REGRESSION: unparseable/garbage string body does not throw and defaults to deterministic with evidence', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: '{not valid json' },
    ]);
    let v;
    expect(() => { v = classifySessionDir(dir); }).not.toThrow();
    expect(v.transient).not.toBe(true);
    expect(typeof v.evidence).toBe('string');
    expect(v.evidence.length).toBeGreaterThan(0);
  });

  test('OBJECT body still works (parser stays tolerant of both shapes)', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: { summary: 'Applied all fixes', verdict: 'complete', paths: [] } },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('unparseable body from wrapper does not classify clean-result and defaults to deterministic', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { ts: 1, type: 'result', from: 'wrapper', seq: 3, body: 'not json {{{' },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).not.toBe('clean-result');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/unparseable/);
  });

  test('unparseable body from a real agent name does not classify clean-result and defaults to deterministic', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: 'not json {{{' },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).not.toBe('clean-result');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/unparseable/);
  });

  test('body parsing to a non-object primitive (bare JSON string) does not classify clean-result', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify('just a string') },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).not.toBe('clean-result');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/unparseable/);
  });

  test('body parsing to a non-object primitive (bare number) does not classify clean-result', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: '42' },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).not.toBe('clean-result');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/unparseable/);
  });

  test('REGRESSION: valid string body with verdict=complete still classifies clean-result with transient null', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied all fixes', verdict: 'complete', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
  });

  test('unrecognised/empty session directory defaults to transient:false with explanatory evidence', () => {
    const dir = makeSessionDir();
    const v = classifySessionDir(dir);
    expect(v.transient).toBe(false);
    expect(typeof v.evidence).toBe('string');
    expect(v.evidence.length).toBeGreaterThan(0);
  });

  test('synthetic: worker-result-check no_verdict body is NOT clean-result and matches the wrapper synthetic path', () => {
    const cases = [
      { label: 'no other evidence', tmuxLog: null },
      { label: 'tmux spawnHeadless timeout', tmuxLog: 'spawnHeadless timed out after 300000ms (sid=abc, pane=%1, reason=timeout)\n' },
    ];
    for (const c of cases) {
      const hookDir = makeSessionDir();
      const wrapperDir = makeSessionDir();
      if (c.tmuxLog) {
        writeTmuxLog(hookDir, c.tmuxLog);
        writeTmuxLog(wrapperDir, c.tmuxLog);
      }
      writeOutbox(hookDir, [
        { seq: 1, type: 'result', from: 'worker-result-check', body: JSON.stringify({ summary: 'worker exited without sending a result envelope', verdict: 'no_verdict' }) },
      ]);
      writeOutbox(wrapperDir, [
        { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=unexpected', verdict: 'blocked', paths: [] }) },
      ]);
      const hook = classifySessionDir(hookDir);
      const wrapper = classifySessionDir(wrapperDir);
      expect(hook.category).not.toBe('clean-result');
      expect(hook.category).toBe(wrapper.category);
      expect(hook.transient).toBe(wrapper.transient);
    }
  });

  test('synthetic: worker-result-check no_verdict body with salvaged paths classifies identically to the plain body', () => {
    const summary = 'worker exited without sending a result envelope';
    const plainDir = makeSessionDir();
    const salvagedDir = makeSessionDir();
    writeOutbox(plainDir, [
      { seq: 1, type: 'result', from: 'worker-result-check', body: JSON.stringify({ summary, verdict: 'no_verdict' }) },
    ]);
    writeOutbox(salvagedDir, [
      { seq: 1, type: 'result', from: 'worker-result-check', body: JSON.stringify({ summary, verdict: 'no_verdict', paths: ['/x/outputDir/changes.md'], salvaged: true }) },
    ]);
    const plain = classifySessionDir(plainDir);
    const salvaged = classifySessionDir(salvagedDir);
    expect(plain.category).not.toBe('clean-result');
    expect(salvaged.category).toBe(plain.category);
    expect(salvaged.transient).toBe(plain.transient);
  });

  test('genuine: coder result with verdict=no_verdict still takes the genuine branch', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'coder', body: JSON.stringify({ summary: 'Applied fixes', verdict: 'no_verdict', paths: [] }) },
    ]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('clean-result');
    expect(v.transient).toBe(null);
    expect(v.evidence).toMatch(/genuine result verdict=no_verdict/);
  });
});

describe('classifyPaneDeath adapter (lib/loop-termination.js options.classifyPaneDeath seam)', () => {
  test('returns "transient" for a round pointing at a transient pane-death session dir', () => {
    const dir = makeSessionDir();
    writeTmuxLog(dir, 'Command failed: tmux pipe-pane -t %3\n');
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=pane-died', verdict: 'blocked', paths: [] }) },
    ]);
    expect(classifyPaneDeath({ session_dir: dir })).toBe('transient');
  });

  test('returns "deterministic" for a round pointing at exit_code=137', () => {
    const dir = makeSessionDir();
    writeOutbox(dir, [
      { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=137, signal=SIGKILL); reason=pane-died', verdict: 'blocked', paths: [] }) },
    ]);
    expect(classifyPaneDeath({ session_dir: dir })).toBe('deterministic');
  });

  test('returns "deterministic" when round has no session_dir', () => {
    expect(classifyPaneDeath({})).toBe('deterministic');
    expect(classifyPaneDeath(null)).toBe('deterministic');
  });
});

describe('classifySessionDir - herdr-runner.log', () => {
  function writeHerdrLog(dir, content) {
    fs.writeFileSync(path.join(dir, 'herdr-runner.log'), content);
  }
  const paneDied = { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=pane-died', verdict: 'blocked', paths: [] }) };

  test('hit-timeout: herdr-runner.log timeout marker, no outbox result', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, '[herdr-runner] spawn sid=abc pane=w1:p2 tab=w1:t1 ws=w1\nspawnHeadless timed out after 300000ms (sid=abc, pane=w1:p2, reason=timeout)\n');
    writeOutbox(dir, [{ seq: 1, type: 'progress', from: 'coder', body: 'working on it' }]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/spawnHeadless timed out after/);
  });

  test('hit-timeout: herdr-runner.log timeout marker with a synthetic pane-died result', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'spawnHeadless timed out after 300000ms (sid=abc, pane=w1:p2, reason=timeout)\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
  });

  test('TRANSIENT pane-death: Command failed: herdr in herdr-runner.log with synthetic result', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'boot\nCommand failed: herdr pane.get unavailable\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed: herdr pane\.get/);
  });

  test('TRANSIENT launch-death: Command failed: herdr with no outbox at all', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'Command failed: herdr ping unavailable\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed: herdr ping/);
  });

  test('both runner logs present still classify', () => {
    const dir = makeSessionDir();
    writeTmuxLog(dir, 'unrelated tmux line\n');
    writeHerdrLog(dir, 'Command failed: herdr pane.split pane_not_found\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
  });

  test('herdr-runner.log without failure markers stays deterministic', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, '[herdr-runner] spawn sid=abc pane=w1:p2 tab=w1:t1 ws=w1\n[herdr-runner] subscriber down 1200ms, reconciling\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
  });
});

describe('classifySessionDir - herdr pane-died / restart logs (D4)', () => {
  const paneDied = { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=pane-died', verdict: 'blocked', paths: [] }) };
  const writeHerdrLog = (dir, c) => fs.writeFileSync(path.join(dir, 'herdr-runner.log'), c);

  test('legacy-grammar pane-died log is pane-death, not hit-timeout', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, '[herdr-runner] spawn sid=abc pane=w1:p2 tab=w1:t1 ws=w1\nspawnHeadless timed out after 812ms (sid=abc, pane=w1:p2, reason=pane-died)\n[herdr-runner] exit error: spawnHeadless timed out after 812ms (sid=abc, pane=w1:p2, reason=pane-died)\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
  });

  test('legacy-grammar herdr-restart log with no result is not hit-timeout', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'spawnHeadless timed out after 40ms (sid=abc, pane=w1:p2, reason=herdr-restart)\n');
    writeOutbox(dir, [{ seq: 1, type: 'progress', from: 'coder', body: 'x' }]);
    expect(classifySessionDir(dir).category).toBe('api-stall');
  });

  test('new-grammar worker-ended pane-died log is pane-death', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, '[herdr-runner] worker ended reason=pane-died sid=abc pane=w1:p2\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.evidence).not.toMatch(/timed out/);
  });

  test('hit-timeout evidence names herdr-runner.log when that log matched', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'spawnHeadless timed out after 300000ms (sid=abc, pane=w1:p2, reason=timeout)\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.evidence).toMatch(/herdr-runner\.log/);
    expect(v.evidence).not.toMatch(/tmux-runner\.log/);
  });

  test('no-result hit-timeout evidence names herdr-runner.log', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'spawnHeadless timed out after 300000ms (sid=abc, pane=w1:p2, reason=timeout)\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.evidence).toMatch(/herdr-runner\.log/);
  });

  test('infra-race evidence names the log it matched', () => {
    const dir = makeSessionDir();
    writeHerdrLog(dir, 'Command failed: herdr pane.get unavailable\n');
    writeOutbox(dir, [paneDied]);
    expect(classifySessionDir(dir).evidence).toMatch(/herdr-runner\.log/);
  });
});

describe('classifySessionDir - rex-runner.log', () => {
  const writeRexLog = (dir, c) => fs.writeFileSync(path.join(dir, 'rex-runner.log'), c);
  const paneDied = { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=pane-died', verdict: 'blocked', paths: [] }) };
  const timeoutLine = '[rex-runner] worker ended reason=timeout sid=abc block=block:1\n';

  test('hit-timeout: rex hard-timeout line, no outbox result', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, '[rex-runner] launch sid=abc\n' + timeoutLine);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.transient).toBe(false);
    expect(v.evidence).toMatch(/rex-runner\.log/);
  });

  test('hit-timeout: rex timeout line with a synthetic pane-died result', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, timeoutLine);
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('hit-timeout');
    expect(v.evidence).toMatch(/rex-runner\.log/);
  });

  test('other rex endings are not hit-timeout', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, '[rex-runner] worker ended reason=pane-died sid=abc block=block:1\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.evidence).not.toMatch(/timed out/);
  });

  test('TRANSIENT pane-death: Command failed: rex in rex-runner.log with a synthetic result', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, 'boot\nCommand failed: rex run --json\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/rex-runner\.log/);
    expect(v.evidence).toMatch(/Command failed: rex run/);
  });

  test('TRANSIENT launch-death: Command failed: rex with no outbox', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, 'Command failed: rex new advisor\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed: rex new/);
  });

  test('TRANSIENT: a real rex-runner "Command failed" line plus a sealed reason=unexpected outbox is retryable', async () => {
    const { makeCtx } = require('../lib/rex-runner');
    const lines = [];
    const ctx = makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec: async () => ({ code: 4, stdout: '', stderr: 'no server' }), log: (l) => lines.push(l) });
    await ctx.rex(['run', '-s', 'session:s1', '--json']);
    const dir = makeSessionDir();
    writeRexLog(dir, lines.join('\n') + '\n[rex-runner] worker ended reason=unexpected sid=abc block=null\n');
    const unexpected = { seq: 1, type: 'result', from: 'wrapper', body: JSON.stringify({ summary: 'worker exited without result (exit_code=unknown); reason=unexpected', verdict: 'blocked', paths: [] }) };
    writeOutbox(dir, [unexpected]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed: rex run/);
  });

  test('r2 m2: per-second probe failures followed by a sealed pane-died outbox are not retryable', async () => {
    const { makeCtx, blockState } = require('../lib/rex-runner');
    const lines = [];
    const ctx = makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec: async () => ({ code: 4, stdout: '', stderr: 'no server' }), log: (l) => lines.push(l) });
    await blockState(ctx, 'block:1');
    await blockState(ctx, 'block:1');
    const dir = makeSessionDir();
    writeRexLog(dir, lines.join('\n') + '\n[rex-runner] worker ended reason=pane-died sid=abc block=block:1\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
  });

  test('r2 m2: a terminal "Command failed: rex block close" line from a real call is still retryable', async () => {
    const { makeCtx } = require('../lib/rex-runner');
    const lines = [];
    const ctx = makeCtx({ rexBin: '/fake/rex', globalArgs: [], exec: async () => ({ code: 4, stdout: '', stderr: 'no server' }), log: (l) => lines.push(l) });
    await ctx.rex(['block', 'close', 'block:1'], { autostart: false });
    const dir = makeSessionDir();
    writeRexLog(dir, lines.join('\n') + '\n[rex-runner] worker ended reason=pane-died sid=abc block=block:1\n');
    writeOutbox(dir, [paneDied]);
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(true);
    expect(v.evidence).toMatch(/Command failed: rex block/);
  });

  test('r3 M3: an anchored split that exits 3 and then succeeds on retry does not make a later pane-died retryable', async () => {
    const { spawnHeadlessRex } = require('../lib/rex-runner');
    const dir = makeSessionDir();
    fs.mkdirSync(path.join(dir, 'channel'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'launch.sh'), '#!/bin/bash\n');
    fs.writeFileSync(path.join(dir, 'prompt.txt'), 'x');
    const lines = [];
    let gone = false;
    const exec = async (bin, argv) => {
      const a = argv[0] === '--autostart=false' ? argv.slice(1) : argv;
      if (a[0] === 'ls') return { code: 0, stdout: JSON.stringify([{ session_id: 'session:s1', label: 'advisor' }]), stderr: '' };
      if (a[0] === 'block' && a[1] === 'ls') return { code: 1, stdout: '', stderr: 'transient' };
      if (a[0] === 'run' && a.includes('--split')) return { code: 3, stdout: '', stderr: 'anchor gone' };
      if (a[0] === 'run') { const f = a[a.indexOf('_') + 1]; setTimeout(() => { try { fs.unlinkSync(f); } catch (_) { /* gone */ } gone = true; }, 5); return { code: 0, stdout: JSON.stringify({ window_id: 'window:w', block_ids: ['block:1'] }), stderr: '' }; }
      if (a[0] === 'block' && a[1] === 'call') return gone ? { code: 3, stdout: '', stderr: 'gone' } : { code: 0, stdout: '{"last_exit":null}', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const savedHome = process.env.HOME;
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-home-'));
    try {
      await expect(spawnHeadlessRex({
        sid: 'abc', agent: 'coder', launchScript: path.join(dir, 'launch.sh'), promptFile: path.join(dir, 'prompt.txt'), logFile: path.join(dir, 'claude.log'),
        timeoutMs: 5000, env: { PATH: '/usr/bin:/bin', ADVISOR_TMUX_MULTIPLEX: '1' }, rexBin: '/fake/rex', globalArgs: [], exec,
        lockDir: path.join(dir, 'lock'), cwd: dir, envFileWaitMs: 50, log: (l) => lines.push(l),
      })).rejects.toThrow(/pane-died/);
    } finally { process.env.HOME = savedHome; }
    writeRexLog(dir, lines.join('\n') + '\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('pane-death');
    expect(v.transient).toBe(false);
  });

  test('rex-runner.log without markers stays deterministic', () => {
    const dir = makeSessionDir();
    writeRexLog(dir, '[rex-runner] spawn sid=abc block=block:1\n');
    const v = classifySessionDir(dir);
    expect(v.category).toBe('launch-death');
    expect(v.transient).toBe(false);
  });
});
