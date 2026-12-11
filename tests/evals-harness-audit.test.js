const { test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { select, loadCandidates, bandLabel } = require('../evals/harness-audit/select-cases');
const { estimate, sessionCosts, entryCost } = require('../evals/harness-audit/estimate-cost');

const bands = [{ low: 0, high: 49, model: 'claude-haiku-5-5', reasoning: 'low' }, { low: 50, high: 100, model: 'claude-opus-5-5', reasoning: 'high' }];

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-'));
  const runs = path.join(d, 'runs');
  const mk = (sid, meta, raw) => {
    fs.mkdirSync(path.join(runs, sid), { recursive: true });
    fs.writeFileSync(path.join(runs, sid, 'meta.json'), raw || JSON.stringify({ sid, claudeSessionId: 'u-' + sid, ...meta }, null, 2));
  };
  mk('s1', { agent: 'coder', intelligence: 60 });
  mk('s2', { agent: 'coder', intelligence: 60 });
  mk('s3', { agent: 'researcher', intelligence: 20 });
  mk('s4', { agent: 'coder', intelligence: 60, isTestSession: true });
  mk('s5', { agent: 'coder' });
  fs.mkdirSync(path.join(d, 'state'));
  const snap = (sid, out) => JSON.stringify({ sid, counting: 'dedupe-v3', by_model: { 'claude-opus-5-5': { input_tokens: 1e6, output_tokens: out, cache_read_input_tokens: 0, cache_creation_5m_input_tokens: 0, cache_creation_1h_input_tokens: 0 } } });
  fs.writeFileSync(path.join(d, 'state', 'token-usage.jsonl'), [snap('u-s1', 1), snap('u-s1', 1e6), snap('u-s3', 0)].join('\n') + '\n');
  return { d, runs, state: path.join(d, 'state') };
}

test('skips test sessions and rows without tier', () => {
  const f = fixture();
  const c = loadCandidates(f.runs, bands);
  expect(c.map((x) => x.sid)).toEqual(['s1', 's2', 's3']);
  expect(Object.keys(c[0]).sort()).toEqual(['agent', 'sid', 'tier']);
});

test('select is stratified across tier and agent', () => {
  const f = fixture();
  const picked = select(loadCandidates(f.runs, bands), 2);
  expect(new Set(picked.map((p) => p.agent)).size).toBe(2);
  expect(bandLabel({ model: 'claude-x', reasoning: 'low' }, bands)).toBe('x/low');
});

test('cost uses last snapshot per sid and reports missing', () => {
  const f = fixture();
  const cases = loadCandidates(f.runs, bands);
  const { rows, missing } = sessionCosts(cases, f.runs, f.state);
  expect(missing).toBe(1);
  const s1 = rows.find((r) => r.sid === 's1');
  const rate = entryCost({ by_model: { 'claude-opus-5-5': { input_tokens: 1e6, output_tokens: 1e6 } } }).cost;
  expect(s1.cost).toBeCloseTo(rate, 6);
  const est = estimate(rows, [{ item: 'X', name: 'a', rounds: 2, multiplier: 1.5 }]);
  expect(est.plan).toBeCloseTo(est.baseline * 3, 6);
});
