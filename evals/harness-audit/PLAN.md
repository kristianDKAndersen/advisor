# harness-audit measurement plan

Nothing here has been run. No eval round, no `claude` or `summon` process. Items come from the 2026-12-11 harness audit (`.advisor-output/harness-audit-20261211/report.md`, gitignored).

## Reuse and gaps

- Reuse: `evals/coder-cost/run.js` (worktree + `claude -p` runner, `pass|fail|timeout|error`, two cost instruments), `report.js`, `configs.json`. This plan adds case selection, cost estimation and `replay.js`, a summon-based replay runner (see "Running").
- `coder-cost/cases.jsonl` holds coder-only cases with hidden tests. The cases selected here are historical sessions (sids only), so they cover other agents and serve as strata and cost baselines. `replay.js` replays them through `bin/summon`. For coder-only arms (H-1, M-5, M-6, L-4) the first round can use `coder-cost` cases through `run.js`.
- "Tier" in `select-cases.js` is the intelligence band (`model/reasoning` from `adapter/intelligence-map.json`). `meta.json` has no tier field. The `fact|comparison|deep_research|fixated` tier lives in the Advisor's session.json, not per worker, so it is not used. M-5 therefore needs its tier mapped by hand.
- Several arms need a code or env change in `lib/`, which is out of scope here (see "Knob" per item). Those arms are listed but not wired.

## Metrics (all items)

- Cost per completed task, split by billing class (input, output, cache read, cache write 5m/1h), from `token-usage.jsonl` by_model rows, priced with `priceForModel`.
- Verdict (`complete|partial|blocked|no_verdict`), turns, wall-clock, and counts of cap hits (budget denial) and `no_verdict` / timeout hits.
- Keep `timeout` separate from `pane-died` (`lib/tmux-runner.js:810`).

## Run first: run-to-run spread

Run the control arm alone, 3 rounds, same cases, before any arm. Report per-case cost CV and verdict flips. An arm difference smaller than that spread is noise. Estimate: control x 3 rounds, see the table. All items share this control.

## H-1 effort sweep per band

- Arms: control (current map); Opus bands 85-100 all at `medium` (95-100 `max` kept as a second arm only if `medium` beats `high`); Sonnet bands 50-84 at `medium`, with researcher/fact-checker agents at `low`.
- Knob: `reasoning` per band in `adapter/intelligence-map.json` (copy the map per arm; do not edit the repo file).
- Metrics: common set, judged on cost per completed task and verdict. Run per band, since bands use different models.

## M-5 advisory tool-call budget

- Arms: shown budget (control, `TIER_BUDGETS` 15/25/40/20); budget x2; budget hidden.
- Knob: `TIER_BUDGETS` at `lib/summon.js:452` is a literal with no env override, so the x2 and hidden arms need a patched copy. `--tool-budget N` makes the cap hard, which is a different treatment. Do not mix the two.
- Metrics: tool calls per worker, share ending at or near the figure, `partial` count in that group.

## M-6 wall-clock timeouts

- Arms: current defaults (coder 1800/2400, review 2400/3000, other 1500); x1.5.
- Knob: `--timeout` on summon (`lib/summon.js:54`), clamped 60-3600 (`:720-728`). An explicit value turns off the coder dynamic timeout, so state the value per agent.
- Metrics: wall-clock by agent, tier and band; timeout count vs pane-died count.

## M-7 context-pressure notice at 200K

- Arms: notice at 200K (control); notice off.
- Knob: `ADVISOR_HANDOVER_TOKENS` (`.claude/hooks/context-pressure.js:76`); a very large value is the off arm.
- Applies to the Advisor session, not workers. Use long tasks only, since short ones never reach 200K. Metrics: handover + `/clear` vs continue, on rework and cost per completed task. Also re-run the 4c415fe simulation at the Opus 5.5 cache-read price.

## L-3 eco rules

- Arms: eco on (control); `ADVISOR_ECO=0`.
- Knob: `ADVISOR_ECO` read at `lib/summon.js:302`.
- Metrics: common set, plus verification misses on Sonnet 5.5 at `low` effort (changes that skip verification).

## L-4 coder 3-file cap

- Arms: cap of 3 files per job (control); cap of 5.
- Knob: doctrine text at `claude.md:362`, so the arm is a brief-splitting policy and not a flag. Group cases by files touched.
- Metrics: pane deaths and timeouts per files-per-job, plus the common set.

## Case set

`select-cases.js` picks 24 sessions, stratified round-robin over (band, agent), newest first within a stratum. It skips `"isTestSession": true` and sessions without `claudeSessionId` or a derivable band. `cases.jsonl` holds sid, tier and agent only.

Dry run (`node evals/harness-audit/select-cases.js --dry-run`): 24 selected. Per band: haiku-5-5/high 6, haiku-5-5/low 3, opus-5-5/high 4, opus-5-5/max 3, opus-5-5/medium 6, sonnet-5-5/high 2.

## Cost estimate

From `node evals/harness-audit/estimate-cost.js`. Baseline is the historical cost of the selected sessions, last snapshot per sid (the cases are drawn from past traffic and are not rerun yet). Arm multipliers in `arms.json` are **assumptions** (1.0 unless a cheaper or dearer arm is expected): 0.8 for the lower-effort H-1 arms and 1.2 for `ADVISOR_ECO=0` are guesses, not measurements. 2 of 24 cases have no usage row and are excluded, so the baseline is understated. Every item repeats its own control, so the plan total counts controls several times; sharing one control across items would cut it.

cases costed: 22 (no usage row: 2)
baseline (one pass over all cases at historical cost): $52.30
by billing class: input $9.57, output $21.01, cache_read $6.89, cache_write $14.83

| item | arm | rounds | USD/round | USD total |
|---|---|---|---|---|
| H-1 | control (current map) | 3 | $52.30 | $156.90 |
| H-1 | opus bands -> medium | 3 | $41.84 | $125.52 |
| H-1 | sonnet bands -> medium | 3 | $41.84 | $125.52 |
| M-5 | budget shown (control) | 3 | $52.30 | $156.90 |
| M-5 | budget x2 | 3 | $52.30 | $156.90 |
| M-5 | budget hidden | 3 | $52.30 | $156.90 |
| M-6 | timeout control | 3 | $52.30 | $156.90 |
| M-6 | timeout x1.5 | 3 | $52.30 | $156.90 |
| M-7 | notice at 200K (control) | 3 | $52.30 | $156.90 |
| M-7 | notice off | 3 | $52.30 | $156.90 |
| L-3 | eco on (control) | 3 | $52.30 | $156.90 |
| L-3 | ADVISOR_ECO=0 | 3 | $62.76 | $188.28 |
| L-4 | coder cap 3 files (control) | 3 | $52.30 | $156.90 |
| L-4 | coder cap 5 files | 3 | $52.30 | $156.90 |

whole plan: $2165.27

Reading it: the whole plan as written costs about $2.2K, so run order matters. The control-only spread run is about $157. Decide the remaining rounds after seeing that spread.

## Running

`replay.js` re-runs `cases.jsonl` sessions through `bin/summon` per arm. Task text, agent, goal and intelligence are read from `~/.advisor/runs/<sid>/meta.json` at run time.

- Dry run (default, spawns nothing): `node evals/harness-audit/replay.js --arm 'ADVISOR_ECO=0' --cases evals/harness-audit/cases.jsonl --limit 2`
- Execute: add `--execute` and set `ADVISOR_EVAL_BUDGET_USD=<number>`. Without a numeric budget it exits 2. It also exits 2 if the historical-cost estimate (arm multiplier applied) exceeds the budget. Not yet exercised against a real summon.
- `--execute` also exits 2 when any selected case has no token-usage row, naming the count, because the estimate would otherwise undercount.
- `--execute` runs cases serially: after each `bin/summon` it parses the returned `sid` and waits with `bin/advisor-observe <sid>` before the next. If summon returns no sid it stops. Tests stub both via `ADVISOR_EVAL_SUMMON` and `ADVISOR_EVAL_OBSERVE`.
- Cases whose task matches `push|pull request|PR|gh |jira|ticket|deploy|publish` (case-insensitive; `PR` and `gh` as whole words) are excluded, in dry-run and execute, and the count is printed to stderr. This avoids replaying outward-facing steps against live repos.
- Collect: `node evals/harness-audit/replay.js collect <replay-sid>...` prints `{sid, verdict, cost_usd, by_class}` per line, from the sid's last `result` and the `bin/advisor-cost` pricing.
- Overrides: H-1 remaps intelligence (opus 90-100 -> 87, sonnet 70-84 -> 55); L-3 sets `ADVISOR_ECO=0`; M-6 `timeout x1.5` passes `--timeout` (meta `timeoutSec` or 1500, times 1.5, clamped 60-3600). The H-1 sonnet arm remaps to sonnet/medium only; the researcher/fact-checker-at-low half is not implemented (the map has no sonnet/low band).
- Manual, not replayable: every M-7 (Advisor session) and L-4 (doctrine policy) arm, controls included; the H-1 control covers the shared spread. M-5 `x2` and `hidden` need a patched `lib/summon.js`; the replay refuses them.
