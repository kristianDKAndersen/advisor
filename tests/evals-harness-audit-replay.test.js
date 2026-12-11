const { test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPLAY = path.join(__dirname, '..', 'evals', 'harness-audit', 'replay.js');

function fixture({ full = false, extra = {} } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'har-'));
  const runs = path.join(d, 'runs');
  const state = path.join(d, 'state');
  fs.mkdirSync(state);
  const mk = (sid, meta, outbox) => {
    fs.mkdirSync(path.join(runs, sid, 'channel'), { recursive: true });
    fs.writeFileSync(path.join(runs, sid, 'meta.json'), JSON.stringify({ sid, claudeSessionId: 'u-' + sid, goal: 'done it', ...meta }));
    if (outbox) fs.writeFileSync(path.join(runs, sid, 'channel', 'outbox.jsonl'), outbox);
  };
  mk('a1', { agent: 'coder', task: "fix it's broken", intelligence: 95, timeoutSec: 2400 },
    JSON.stringify({ type: 'result', body: JSON.stringify({ verdict: 'complete' }) }) + '\n');
  mk('a2', { agent: 'researcher', task: 'look up x', intelligence: 75 });
  mk('a3', { agent: 'coder', task: 'unused', intelligence: 60 });
  for (const [sid, task] of Object.entries(extra)) mk(sid, { agent: 'coder', task, intelligence: 95 });
  const sids = ['a1', 'a2', 'a3', ...Object.keys(extra)];
  const cases = path.join(d, 'cases.jsonl');
  fs.writeFileSync(cases, sids.map((sid) => JSON.stringify({ sid })).join('\n') + '\n');
  const rowFor = (sid) => JSON.stringify({ sid: 'u-' + sid, counting: 'dedupe-v3', by_model: { 'claude-opus-5-5': { input_tokens: 1e6, output_tokens: 0 } } });
  const costed = full ? sids : ['a1'];
  fs.writeFileSync(path.join(state, 'token-usage.jsonl'), costed.map(rowFor).join('\n') + '\n');
  // Stubs log every call; tests never run the real summon or advisor-observe.
  const log = path.join(d, 'calls.log');
  const stub = (name, body) => { const f = path.join(d, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
  const summon = stub('summon-stub', `n=$(grep -c '^summon' "${log}" 2>/dev/null); echo "summon $*" >> "${log}"; echo "{\\"sid\\":\\"r$((n+1))\\"}"`);
  const observe = stub('observe-stub', `echo "observe $*" >> "${log}"`);
  return { d, runs, state, cases, log, summon, observe };
}

const run = (f, args, env = {}) =>
  spawnSync('node', [REPLAY, '--runs-dir', f.runs, '--state-dir', f.state, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_EVAL_BUDGET_USD: '', ...env },
  });

test('dry-run prints one summon command per case with ADVISOR_ECO=0', () => {
  const f = fixture();
  const r = run(f, ['--arm', 'ADVISOR_ECO=0', '--cases', f.cases, '--limit', '2']);
  expect(r.status).toBe(0);
  const lines = r.stdout.trim().split('\n');
  expect(lines.length).toBe(2);
  expect(lines[0]).toBe("ADVISOR_ECO=0 bin/summon --agent 'coder' --task 'fix it'\\''s broken' --goal 'done it' --intelligence '95'");
  expect(lines[1]).toContain("--agent 'researcher'");
});

test('H-1 arm remaps intelligence band; M-6 arm scales timeout', () => {
  const f = fixture();
  const h1 = run(f, ['--arm', 'opus bands -> medium', '--cases', f.cases]).stdout.trim().split('\n');
  expect(h1[0]).toContain("--intelligence '87'");
  expect(h1[1]).toContain("--intelligence '75'");
  const m6 = run(f, ['--arm', 'timeout x1.5', '--cases', f.cases, '--limit', '1']).stdout;
  expect(m6).toContain("--timeout '3600'");
  expect(m6).not.toContain('ADVISOR_ECO');
});

test('--execute without ADVISOR_EVAL_BUDGET_USD refuses with exit 2', () => {
  const f = fixture();
  const r = run(f, ['--arm', 'ADVISOR_ECO=0', '--cases', f.cases, '--execute']);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('ADVISOR_EVAL_BUDGET_USD');
  expect(r.stdout).toBe('');
});

test('--execute with a non-numeric budget refuses; unknown and manual arms exit 2', () => {
  const f = fixture();
  expect(run(f, ['--arm', 'ADVISOR_ECO=0', '--cases', f.cases, '--execute'], { ADVISOR_EVAL_BUDGET_USD: 'lots' }).status).toBe(2);
  expect(run(f, ['--arm', 'nope', '--cases', f.cases]).status).toBe(2);
  expect(run(f, ['--arm', 'notice off', '--cases', f.cases]).status).toBe(2);
});

test('--execute refuses when estimate exceeds the budget, before spawning', () => {
  const f = fixture({ full: true });
  const r = run(f, ['--arm', 'ADVISOR_ECO=0', '--cases', f.cases, '--execute'], { ADVISOR_EVAL_BUDGET_USD: '0.01' });
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('exceeds');
});

test('collect prints verdict and cost per sid as JSONL', () => {
  const f = fixture();
  const r = run(f, ['collect', 'a1', 'a2']);
  const [a, b] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(a.sid).toBe('a1');
  expect(a.verdict).toBe('complete');
  expect(a.cost_usd).toBeGreaterThan(0);
  expect(b).toMatchObject({ sid: 'a2', verdict: 'no_verdict', cost_usd: null, cost_source: null });
  expect(a.cost_source).toBe('accrued');
});

test('collect prices an unaccrued sid from its live transcript', () => {
  const f = fixture();
  const ws = path.join(f.d, 'ws-a2');
  const meta = JSON.parse(fs.readFileSync(path.join(f.runs, 'a2', 'meta.json'), 'utf8'));
  fs.writeFileSync(path.join(f.runs, 'a2', 'meta.json'), JSON.stringify({ ...meta, workspace: ws }));
  const projects = path.join(f.d, 'projects');
  const tdir = path.join(projects, ws.replace(/[/.]/g, '-'));
  fs.mkdirSync(tdir, { recursive: true });
  const msg = { message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 1e6, output_tokens: 0 } } };
  fs.writeFileSync(path.join(tdir, 'u-a2.jsonl'), JSON.stringify(msg) + '\n');
  const r = run(f, ['collect', 'a2'], { ADVISOR_CLAUDE_PROJECTS_DIR: projects });
  const b = JSON.parse(r.stdout.trim());
  expect(b.cost_source).toBe('live');
  expect(b.cost_usd).toBeGreaterThan(0);
});

const exec = (f, arm, args = []) =>
  run(f, ['--arm', arm, '--cases', f.cases, '--execute', ...args], {
    ADVISOR_EVAL_BUDGET_USD: '1000', ADVISOR_EVAL_SUMMON: f.summon, ADVISOR_EVAL_OBSERVE: f.observe,
  });
const calls = (f) => (fs.existsSync(f.log) ? fs.readFileSync(f.log, 'utf8').trim().split('\n') : []);

test('--execute refuses when any selected case has no cost row, naming the count', () => {
  const f = fixture();
  const r = exec(f, 'ADVISOR_ECO=0');
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('2 case');
  expect(calls(f)).toEqual([]);
});

test('--execute runs serially: waits on each replay sid before the next summon', () => {
  const f = fixture({ full: true });
  const r = exec(f, 'ADVISOR_ECO=0');
  expect(r.status).toBe(0);
  const c = calls(f).map((l) => l.split(' ')[0] + (l.startsWith('observe') ? ' ' + l.split(' ')[1] : ''));
  expect(c).toEqual(['summon', 'observe r1', 'summon', 'observe r2', 'summon', 'observe r3']);
});

test('--execute excludes outward-facing tasks and reports the count', () => {
  const f = fixture({ full: true, extra: { b1: 'Open a PR and update the jira ticket', b2: 'improve the process', b3: 'deploy it' } });
  const r = exec(f, 'ADVISOR_ECO=0');
  expect(r.status).toBe(0);
  expect(r.stderr).toContain('excluded 2');
  const s = calls(f).filter((l) => l.startsWith('summon'));
  expect(s.length).toBe(4);
  expect(s.join('\n')).toContain('improve the process');
  expect(s.join('\n')).not.toContain('jira');
  expect(s.join('\n')).not.toContain('deploy');
});

test('--execute excludes every browser-agent case, whatever its task text says', () => {
  const f = fixture({ full: true });
  fs.mkdirSync(path.join(f.runs, 'w1', 'channel'), { recursive: true });
  fs.writeFileSync(path.join(f.runs, 'w1', 'meta.json'), JSON.stringify({ sid: 'w1', claudeSessionId: 'u-w1', agent: 'browser', task: 'fill in the form once', intelligence: 85 }));
  fs.appendFileSync(f.cases, JSON.stringify({ sid: 'w1' }) + '\n');
  const r = exec(f, 'ADVISOR_ECO=0');
  expect(r.status).toBe(0);
  expect(r.stderr).toContain('excluded 1');
  const s = calls(f).filter((l) => l.startsWith('summon'));
  expect(s.length).toBe(3);
  expect(s.join('\n')).not.toContain('browser');
});

test('--execute terminates a replay that asks a question (observe exit 4) and logs it, then continues', () => {
  const f = fixture({ full: true });
  fs.writeFileSync(f.observe, `#!/bin/sh\necho "observe $*" >> "${f.log}"\n[ "$1" = r2 ] && exit 4\nexit 0\n`, { mode: 0o755 });
  const term = path.join(f.d, 'term-stub');
  fs.writeFileSync(term, `#!/bin/sh\necho "terminate $*" >> "${f.log}"\n`, { mode: 0o755 });
  const r = run(f, ['--arm', 'ADVISOR_ECO=0', '--cases', f.cases, '--execute'], {
    ADVISOR_EVAL_BUDGET_USD: '1000', ADVISOR_EVAL_SUMMON: f.summon, ADVISOR_EVAL_OBSERVE: f.observe, ADVISOR_EVAL_TERMINATE: term,
  });
  expect(r.status).toBe(0);
  expect(calls(f).filter((l) => l.startsWith('terminate'))).toEqual(['terminate r2']);
  expect(calls(f).filter((l) => l.startsWith('summon')).length).toBe(3);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(lines.find((l) => l.replay_sid === 'r2').observe).toBe('question');
  expect(lines.find((l) => l.replay_sid === 'r1').observe).toBe('done');
});

test('--execute stops without launching more when summon returns no sid', () => {
  const f = fixture({ full: true });
  fs.writeFileSync(f.summon, '#!/bin/sh\necho "summon $*" >> "' + f.log + '"\necho nope\n', { mode: 0o755 });
  const r = exec(f, 'ADVISOR_ECO=0');
  expect(r.status).toBe(2);
  expect(calls(f).length).toBe(1);
});

test('manual-item arms are refused including the control arms of M-7 and L-4', () => {
  const f = fixture();
  for (const arm of ['notice at 200K (control)', 'coder cap 3 files (control)', 'notice off', 'coder cap 5 files']) {
    expect(run(f, ['--arm', arm, '--cases', f.cases]).status).toBe(2);
  }
});

test('H-1 sonnet arm name does not promise a low band; arms.json has no toolBudget', () => {
  const arms = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'harness-audit', 'arms.json'), 'utf8'));
  expect(arms.some((a) => /low/.test(a.name))).toBe(false);
  expect(arms.some((a) => 'toolBudget' in a)).toBe(false);
  const f = fixture();
  const r = run(f, ['--arm', 'sonnet bands -> medium', '--cases', f.cases]).stdout.trim().split('\n');
  expect(r[1]).toContain("--intelligence '55'");
});

test('collect ignores flags after the sid list', () => {
  const f = fixture();
  const r = run(f, ['collect', 'a1', '--limit', '5']);
  expect(r.stdout.trim().split('\n').length).toBe(1);
});
