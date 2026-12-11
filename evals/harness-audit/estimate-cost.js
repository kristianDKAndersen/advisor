#!/usr/bin/env node
'use strict';
// Expected USD per arm per round from historical cost of the selected sids.
// Arm multipliers are assumptions (default 1.0), set in arms.json - not measured.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { readTokenUsage, lastPerSid, priceForModel } = require('../../bin/advisor-cost');

function entryCost(e) {
  let cost = 0;
  const cls = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  for (const [model, u] of Object.entries(e.by_model || {})) {
    const r = priceForModel(model);
    const part = {
      input: ((u.input_tokens || 0) / 1e6) * r.input,
      output: ((u.output_tokens || 0) / 1e6) * r.output,
      cache_read: ((u.cache_read_input_tokens || 0) / 1e6) * r.cache_read,
      cache_write: ((u.cache_creation_5m_input_tokens || 0) / 1e6) * r.cache_creation +
        ((u.cache_creation_1h_input_tokens || 0) / 1e6) * r.cache_write_1h,
    };
    for (const k of Object.keys(cls)) { cls[k] += part[k]; cost += part[k]; }
  }
  return { cost, cls };
}

function sessionCosts(cases, runsDir, stateDir) {
  const last = new Map(lastPerSid(readTokenUsage(stateDir)).map((e) => [e.sid, e]));
  const rows = [];
  let missing = 0;
  for (const c of cases) {
    let uuid;
    try { uuid = JSON.parse(fs.readFileSync(path.join(runsDir, c.sid, 'meta.json'), 'utf8')).claudeSessionId; } catch (_) {}
    const e = uuid && last.get(uuid);
    if (!e || !e.by_model) { missing++; continue; }
    rows.push({ ...c, ...entryCost(e) });
  }
  return { rows, missing };
}

function estimate(rows, arms) {
  const total = rows.reduce((s, r) => s + r.cost, 0);
  const table = arms.map((a) => {
    const perRound = total * (a.multiplier === undefined ? 1 : a.multiplier);
    return { item: a.item, arm: a.name, rounds: a.rounds || 1, perRound, total: perRound * (a.rounds || 1) };
  });
  return { baseline: total, table, plan: table.reduce((s, t) => s + t.total, 0) };
}

function format(rows, missing, est) {
  const usd = (n) => '$' + n.toFixed(2);
  const lines = [];
  lines.push(`cases costed: ${rows.length} (no usage row: ${missing})`);
  lines.push(`baseline (one pass over all cases at historical cost): ${usd(est.baseline)}`);
  const cl = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  for (const r of rows) for (const k of Object.keys(cl)) cl[k] += r.cls[k];
  lines.push('by billing class: ' + Object.keys(cl).map((k) => `${k} ${usd(cl[k])}`).join(', '));
  lines.push('', '| item | arm | rounds | USD/round | USD total |', '|---|---|---|---|---|');
  for (const t of est.table) lines.push(`| ${t.item} | ${t.arm} | ${t.rounds} | ${usd(t.perRound)} | ${usd(t.total)} |`);
  lines.push('', `whole plan: ${usd(est.plan)}`);
  return lines.join('\n');
}

function main(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const runsDir = get('--runs-dir', path.join(os.homedir(), '.advisor', 'runs'));
  const stateDir = get('--state-dir', process.env.ADVISOR_STATE_DIR || path.join(os.homedir(), '.advisor', 'state'));
  const casesPath = get('--cases', path.join(__dirname, 'cases.jsonl'));
  const armsPath = get('--arms', path.join(__dirname, 'arms.json'));
  const cases = fs.readFileSync(casesPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const arms = JSON.parse(fs.readFileSync(armsPath, 'utf8'));
  const { rows, missing } = sessionCosts(cases, runsDir, stateDir);
  console.log(format(rows, missing, estimate(rows, arms)));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { entryCost, sessionCosts, estimate, format };
