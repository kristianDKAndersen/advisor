'use strict';

// Backend selection for worker panes. The env gate is read only at spawn time.
// Teardown reads the persistent runs/<sid>/backend marker first, then runner.json
// (a clean exit deletes runner.json, not the marker). Observe reads runner.json: it needs pane_id.

const fs = require('fs');
const path = require('path');

function isHerdrMode(env = process.env) {
  return env.ADVISOR_HERDR === '1' && env.HERDR_ENV === '1';
}

const RUNNER_BACKENDS = ['herdr', 'rex'];

function readRunnerBackend(runDir) {
  try {
    const marker = fs.readFileSync(path.join(runDir, 'backend'), 'utf8').trim();
    if (RUNNER_BACKENDS.includes(marker)) return marker;
  } catch (_) { /* no marker: fall through to runner.json */ }
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, 'runner.json'), 'utf8'));
    return rec && RUNNER_BACKENDS.includes(rec.backend) ? rec.backend : 'tmux';
  } catch (_) {
    return 'tmux';
  }
}

function resolveSocketPath(env = process.env) {
  if (env.HERDR_SOCKET_PATH) return env.HERDR_SOCKET_PATH;
  const err = new Error('HERDR_SOCKET_PATH is not set');
  err.code = 'HERDR_NO_SOCKET';
  throw err;
}

// The only place the herdr binary name is chosen; callers spawn the result.
function resolveHerdrBin(env = process.env) {
  return env.HERDR_BIN_PATH ? env.HERDR_BIN_PATH : 'herdr';
}

const REX_APP_BIN = '/Applications/Rex Beta.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';

// Never searches PATH: a Homebrew 'rex' is an unrelated tool.
function resolveRexBin(env = process.env, { exists = fs.existsSync } = {}) {
  const candidates = [env.ADVISOR_REX_BIN, env.REX_BIN_DIR && path.join(env.REX_BIN_DIR, 'rex'), REX_APP_BIN];
  return candidates.find((c) => c && path.isAbsolute(c) && exists(c)) || null;
}

function rexGlobalArgs(env = process.env) {
  return env.ADVISOR_REX_SERVER ? ['--autostart=false', '-S', env.ADVISOR_REX_SERVER] : [];
}

// Order: herdr gate, explicit ADVISOR_BACKEND, legacy ADVISOR_TMUX=1, then rex when its binary resolves, else tmux.
function resolveBackend(env = process.env, { rexAvailable } = {}) {
  if (isHerdrMode(env)) return 'herdr';
  const explicit = env.ADVISOR_BACKEND;
  if (explicit === 'rex' || explicit === 'tmux') return explicit;
  if (explicit === 'herdr') return 'tmux';
  // ADVISOR_TMUX_MULTIPLEX is a tmux layout flag, not a backend choice; ADVISOR_TMUX=1 is the legacy tmux opt-in.
  if (env.ADVISOR_TMUX === '1') return 'tmux';
  const hasRex = rexAvailable === undefined ? resolveRexBin(env) !== null : rexAvailable;
  return hasRex ? 'rex' : 'tmux';
}

if (require.main === module) {
  const flag = process.argv[2];
  if (flag === '--print-backend') {
    process.stdout.write(`${resolveBackend()}\n`);
  } else if (flag === '--print-rex-bin') {
    const bin = resolveRexBin();
    if (!bin) process.exit(1);
    process.stdout.write(`${bin}\n`);
  } else {
    process.stderr.write('usage: worker-backend.js --print-backend | --print-rex-bin\n');
    process.exit(2);
  }
}

module.exports = { isHerdrMode, readRunnerBackend, resolveSocketPath, resolveHerdrBin, resolveBackend, resolveRexBin, rexGlobalArgs };
