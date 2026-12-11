#!/usr/bin/env node
'use strict';
// Picks a stratified case set (tier x agent) from run meta.json files.
// Writes sid/tier/agent only - never task text.
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAP_PATH = path.join(__dirname, '..', '..', 'adapter', 'intelligence-map.json');

function bandLabel(meta, bands) {
  const i = meta.intelligence;
  if (typeof i === 'number') {
    const b = bands.find((x) => i >= x.low && i <= x.high);
    if (b) return `${b.model.replace(/^claude-/, '')}/${b.reasoning}`;
  }
  if (meta.model && meta.reasoning) return `${String(meta.model).replace(/^claude-/, '')}/${meta.reasoning}`;
  return null;
}

function loadCandidates(runsDir, bands) {
  const out = [];
  for (const name of fs.readdirSync(runsDir)) {
    const p = path.join(runsDir, name, 'meta.json');
    let raw;
    try { raw = fs.readFileSync(p, 'utf8'); } catch (_) { continue; }
    if (raw.includes('"isTestSession": true') || raw.includes('"isTestSession":true')) continue;
    let m;
    try { m = JSON.parse(raw); } catch (_) { continue; }
    if (!m.sid || !m.agent || !m.claudeSessionId) continue;
    const tier = bandLabel(m, bands);
    if (!tier) continue;
    out.push({ sid: m.sid, tier, agent: m.agent });
  }
  return out.sort((a, b) => (a.sid < b.sid ? -1 : 1));
}

// Round-robin across (tier, agent) strata, newest sid first within a stratum.
function select(cands, n) {
  const strata = new Map();
  for (const c of cands) {
    const k = `${c.tier}|${c.agent}`;
    if (!strata.has(k)) strata.set(k, []);
    strata.get(k).push(c);
  }
  const queues = [...strata.keys()].sort().map((k) => strata.get(k).slice().reverse());
  const picked = [];
  while (picked.length < n && queues.some((q) => q.length)) {
    for (const q of queues) {
      if (picked.length >= n) break;
      if (q.length) picked.push(q.shift());
    }
  }
  return picked.sort((a, b) => (a.sid < b.sid ? -1 : 1));
}

function counts(rows, key) {
  const m = {};
  for (const r of rows) m[r[key]] = (m[r[key]] || 0) + 1;
  return m;
}

function main(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const runsDir = get('--runs-dir', path.join(os.homedir(), '.advisor', 'runs'));
  const n = parseInt(get('--n', '24'), 10);
  const outPath = get('--out', path.join(__dirname, 'cases.jsonl'));
  const bands = JSON.parse(fs.readFileSync(get('--map', MAP_PATH), 'utf8')).bands;
  const rows = select(loadCandidates(runsDir, bands), n);
  if (argv.includes('--dry-run')) {
    console.log(`selected ${rows.length}`);
    const t = counts(rows, 'tier');
    for (const k of Object.keys(t).sort()) console.log(`tier ${k}: ${t[k]}`);
    const a = counts(rows, 'agent');
    for (const k of Object.keys(a).sort()) console.log(`agent ${k}: ${a[k]}`);
    return;
  }
  fs.writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`wrote ${rows.length} cases to ${outPath}`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { bandLabel, loadCandidates, select };
