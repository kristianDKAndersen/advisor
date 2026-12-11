#!/usr/bin/env node
'use strict';
// Replays harness-audit cases per arm via bin/summon. Dry-run by default.
// Task text is read from ~/.advisor/runs/<sid>/meta.json at runtime, never stored here.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { readTokenUsage, lastPerSid } = require('../../bin/advisor-cost');
const { entryCost, sessionCosts } = require('./estimate-cost');
const { transcriptPathFor, sumTranscriptUsage } = require('../../lib/telemetry-backfill');

const SUMMON = path.join(__dirname, '..', '..', 'bin', 'summon');
const OBSERVE = path.join(__dirname, '..', '..', 'bin', 'advisor-observe');
const TERMINATE = path.join(__dirname, '..', '..', 'bin', 'advisor-terminate');
const OBSERVE_STATUS = { 0: 'done', 1: 'blocked', 2: 'timeout', 3: 'stalled', 4: 'question' };
const MANUAL = new Set(['M-7', 'L-4']); // Advisor-session / doctrine items: no flag or env to replay, controls included
const OUTWARD = /push|pull request|\bPR\b|\bgh\s|jira|ticket|deploy|publish/i; // tasks that act on live repos or tickets
const OUTWARD_AGENTS = new Set(['browser']); // acts in the user's signed-in Chrome on live sites; no task text makes that safe to replay
const DEFAULT_TIMEOUT = 1500;
const MIN_TIMEOUT = 60;
const MAX_TIMEOUT = 3600;
// Intelligence remaps keyed by arm name: [from, to, target score].
const REMAPS = {
  'opus bands -> medium': [90, 100, 87],
  'sonnet bands -> medium': [70, 84, 55],
};

function fail(msg) {
  process.stderr.write(`replay: ${msg}\n`);
  process.exit(2);
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function readMeta(runsDir, sid) {
  try { return JSON.parse(fs.readFileSync(path.join(runsDir, sid, 'meta.json'), 'utf8')); } catch (_) { return null; }
}

function buildCommand(arm, meta) {
  const env = {};
  const args = ['--agent', meta.agent, '--task', meta.task, '--goal', meta.goal || ''];
  const remap = REMAPS[arm.name];
  if (remap && typeof meta.intelligence === 'number') {
    const [lo, hi, to] = remap;
    args.push('--intelligence', String(meta.intelligence >= lo && meta.intelligence <= hi ? to : meta.intelligence));
  } else if (typeof meta.intelligence === 'number') {
    args.push('--intelligence', String(meta.intelligence));
  }
  if (arm.name === 'ADVISOR_ECO=0') env.ADVISOR_ECO = '0';
  if (arm.name === 'timeout x1.5') {
    const base = Number(meta.timeoutSec) || DEFAULT_TIMEOUT;
    args.push('--timeout', String(Math.min(MAX_TIMEOUT, Math.max(MIN_TIMEOUT, Math.round(base * 1.5)))));
  }
  return { env, args };
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const render = (c) =>
  [...Object.entries(c.env).map(([k, v]) => `${k}=${v}`), 'bin/summon', ...c.args.map((a, i) => (i % 2 === 0 ? a : q(a)))].join(' ');

function collect(sids, runsDir, stateDir) {
  const last = new Map(lastPerSid(readTokenUsage(stateDir)).map((e) => [e.sid, e]));
  return sids.map((sid) => {
    const meta = readMeta(runsDir, sid);
    let verdict = 'no_verdict';
    try {
      const rows = readJsonl(path.join(runsDir, sid, 'channel', 'outbox.jsonl')).filter((r) => r.type === 'result');
      if (rows.length) verdict = JSON.parse(rows[rows.length - 1].body).verdict || 'no_verdict';
    } catch (_) {}
    const e = meta && meta.claudeSessionId && last.get(meta.claudeSessionId);
    let cost = e && e.by_model ? entryCost(e) : null;
    let source = cost ? 'accrued' : null;
    if (!cost && meta && meta.workspace && meta.claudeSessionId) { // not backfilled yet: price the transcript
      const live = sumTranscriptUsage(transcriptPathFor(meta.workspace, meta.claudeSessionId));
      if (live && live.by_model && Object.keys(live.by_model).length) { cost = entryCost(live); source = 'live'; }
    }
    return { sid, verdict, cost_usd: cost ? cost.cost : null, by_class: cost ? cost.cls : null, cost_source: source };
  });
}

function main(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const runsDir = get('--runs-dir', path.join(os.homedir(), '.advisor', 'runs'));
  const stateDir = get('--state-dir', process.env.ADVISOR_STATE_DIR || path.join(os.homedir(), '.advisor', 'state'));

  if (argv.includes('collect')) {
    const sids = [];
    const rest = argv.slice(argv.indexOf('collect') + 1);
    for (let i = 0; i < rest.length; i++) { if (rest[i].startsWith('--')) i++; else sids.push(rest[i]); }
    for (const r of collect(sids, runsDir, stateDir)) console.log(JSON.stringify(r));
    return;
  }

  const armName = get('--arm');
  const casesFile = get('--cases');
  if (!armName || !casesFile) fail('usage: replay.js --arm <name> --cases <file> [--limit n] [--execute] | collect <sid...>');
  const arms = JSON.parse(fs.readFileSync(get('--arms', path.join(__dirname, 'arms.json')), 'utf8'));
  const arm = arms.find((a) => a.name === armName);
  if (!arm) fail(`unknown arm '${armName}'`);
  if (MANUAL.has(arm.item)) fail(`arm '${armName}' (${arm.item}) is manual, see PLAN.md`);
  if (arm.item === 'M-5' && /x2|hidden/.test(arm.name)) fail(`arm '${armName}' needs a patched lib/summon.js, not replayable`);

  const limit = get('--limit') === undefined ? Infinity : Number(get('--limit'));
  const cases = readJsonl(casesFile).slice(0, limit);
  const plan = [];
  let excluded = 0;
  for (const c of cases) {
    const meta = readMeta(runsDir, c.sid);
    if (!meta || !meta.agent || !meta.task) { process.stderr.write(`replay: skip ${c.sid} (no meta/task)\n`); continue; }
    if (OUTWARD_AGENTS.has(meta.agent) || OUTWARD.test(meta.task)) { excluded++; continue; }
    plan.push({ sid: c.sid, cmd: buildCommand(arm, meta) });
  }
  if (excluded) process.stderr.write(`replay: excluded ${excluded} outward-facing case(s) (browser agent, push/PR/jira/deploy/publish)\n`);

  if (!argv.includes('--execute')) {
    for (const p of plan) console.log(render(p.cmd));
    return;
  }

  const budget = process.env.ADVISOR_EVAL_BUDGET_USD;
  if (budget === undefined || budget.trim() === '' || !Number.isFinite(Number(budget))) {
    fail('--execute needs env ADVISOR_EVAL_BUDGET_USD set to a number');
  }
  const { rows, missing } = sessionCosts(plan, runsDir, stateDir);
  if (missing > 0) fail(`${missing} case(s) have no cost row, so spend cannot be bounded; backfill usage or narrow --cases`);
  const est = rows.reduce((s, r) => s + r.cost, 0) * (arm.multiplier === undefined ? 1 : arm.multiplier);
  if (est > Number(budget)) fail(`estimated $${est.toFixed(2)} exceeds ADVISOR_EVAL_BUDGET_USD=${budget}`);
  for (const p of plan) {
    const r = spawnSync(process.env.ADVISOR_EVAL_SUMMON || SUMMON, p.cmd.args, { env: { ...process.env, ...p.cmd.env }, encoding: 'utf8' });
    let replaySid = null;
    try { replaySid = JSON.parse(r.stdout).sid; } catch (_) {}
    if (!replaySid) {
      console.log(JSON.stringify({ case: p.sid, replay_sid: null, exit: r.status }));
      fail(`no sid from summon for case ${p.sid}; stopping so workers are not flooded`);
    }
    // Serial: wait past the 3600s worker ceiling. A replay has nobody to answer a question, so stop it.
    const o = spawnSync(process.env.ADVISOR_EVAL_OBSERVE || OBSERVE, [replaySid, '--max-wait', '3700'], { stdio: 'ignore' });
    const observe = OBSERVE_STATUS[o.status] || `exit ${o.status}`;
    if (observe === 'question' || observe === 'stalled') spawnSync(process.env.ADVISOR_EVAL_TERMINATE || TERMINATE, [replaySid], { stdio: 'ignore' });
    console.log(JSON.stringify({ case: p.sid, replay_sid: replaySid, exit: r.status, observe }));
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildCommand, render, collect, main };
