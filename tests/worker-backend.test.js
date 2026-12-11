import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { isHerdrMode, readRunnerBackend, resolveSocketPath, resolveHerdrBin, resolveBackend, resolveRexBin, rexGlobalArgs } from '../lib/worker-backend.js';

const REPO = path.resolve(import.meta.dir, '..');
const herdrKeys = () => Object.keys(process.env).filter((k) => k === 'ADVISOR_HERDR' || k.startsWith('HERDR_'));

let saved;
let tmpDir;

beforeEach(() => {
  saved = {};
  for (const k of herdrKeys()) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-backend-'));
});

afterEach(() => {
  for (const k of herdrKeys()) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function thrownError(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe('isHerdrMode', () => {
  test('true only when ADVISOR_HERDR and HERDR_ENV are both exactly "1"', () => {
    expect(isHerdrMode({ ADVISOR_HERDR: '1', HERDR_ENV: '1' })).toBe(true);
  });

  test.each([
    [{}],
    [{ ADVISOR_HERDR: '1' }],
    [{ HERDR_ENV: '1' }],
    [{ ADVISOR_HERDR: '0', HERDR_ENV: '1' }],
    [{ ADVISOR_HERDR: '1', HERDR_ENV: '0' }],
    [{ ADVISOR_HERDR: 'true', HERDR_ENV: '1' }],
    [{ ADVISOR_HERDR: '1', HERDR_ENV: 'true' }],
    [{ ADVISOR_HERDR: '1', HERDR_ENV: '' }],
    [{ ADVISOR_HERDR: '1', HERDR_SOCKET_PATH: '/tmp/herdr.sock', HERDR_PANE_ID: 'p1' }],
  ])('false for %j', (env) => {
    expect(isHerdrMode(env)).toBe(false);
  });

  test('reads process.env when called without an argument', () => {
    process.env.ADVISOR_HERDR = '1';
    process.env.HERDR_ENV = '1';
    expect(isHerdrMode()).toBe(true);
    delete process.env.HERDR_ENV;
    expect(isHerdrMode()).toBe(false);
  });
});

describe('readRunnerBackend', () => {
  const writeRunner = (text) => fs.writeFileSync(path.join(tmpDir, 'runner.json'), text);

  test('"herdr" when runner.json.backend is "herdr"', () => {
    writeRunner(JSON.stringify({ pid: 1, mode: 'herdr', backend: 'herdr', pane_id: 'p1' }));
    expect(readRunnerBackend(tmpDir)).toBe('herdr');
  });

  test('"tmux" when runner.json.backend is "tmux"', () => {
    writeRunner(JSON.stringify({ pid: 1, backend: 'tmux', pane_id: '%3' }));
    expect(readRunnerBackend(tmpDir)).toBe('tmux');
  });

  test('"tmux" for a tmux-era runner.json without a backend key', () => {
    writeRunner(JSON.stringify({ pid: 1, pane_id: '%3' }));
    expect(readRunnerBackend(tmpDir)).toBe('tmux');
  });

  test.each([
    ['no runner.json', null],
    ['empty file', ''],
    ['malformed JSON', '{"backend":'],
    ['JSON null', 'null'],
    ['JSON array', '["herdr"]'],
    ['JSON string', '"herdr"'],
    ['wrong case', JSON.stringify({ backend: 'Herdr' })],
    ['padded value', JSON.stringify({ backend: ' herdr' })],
  ])('"tmux" for %s', (_label, text) => {
    if (text !== null) writeRunner(text);
    expect(readRunnerBackend(tmpDir)).toBe('tmux');
  });

  describe('persistent backend marker', () => {
    const writeMarker = (text) => fs.writeFileSync(path.join(tmpDir, 'backend'), text);

    test('"herdr" from the marker alone (runner.json deleted by a clean exit)', () => {
      writeMarker('herdr\n');
      expect(readRunnerBackend(tmpDir)).toBe('herdr');
    });

    test('marker "herdr" wins over a runner.json that says tmux', () => {
      writeMarker('herdr\n');
      writeRunner(JSON.stringify({ pid: 1, backend: 'tmux' }));
      expect(readRunnerBackend(tmpDir)).toBe('herdr');
    });

    test('a non-herdr marker falls through to runner.json', () => {
      writeMarker('tmux\n');
      writeRunner(JSON.stringify({ pid: 1, backend: 'herdr' }));
      expect(readRunnerBackend(tmpDir)).toBe('herdr');
    });

    test('"tmux" for a junk marker with no runner.json', () => {
      writeMarker('Herdr');
      expect(readRunnerBackend(tmpDir)).toBe('tmux');
    });

    test('"tmux" when the marker path is a directory, without throwing', () => {
      fs.mkdirSync(path.join(tmpDir, 'backend'));
      expect(readRunnerBackend(tmpDir)).toBe('tmux');
    });
  });

  test('"tmux" when runner.json is unreadable as a file, without throwing', () => {
    fs.mkdirSync(path.join(tmpDir, 'runner.json'));
    expect(readRunnerBackend(tmpDir)).toBe('tmux');
  });

  test('"tmux" for a missing run dir and for a non-string run dir, without throwing', () => {
    expect(readRunnerBackend(path.join(tmpDir, 'missing'))).toBe('tmux');
    expect(readRunnerBackend(undefined)).toBe('tmux');
  });
});

describe('resolveSocketPath', () => {
  test('returns HERDR_SOCKET_PATH verbatim', () => {
    expect(resolveSocketPath({ HERDR_SOCKET_PATH: '/run/herdr/test.sock' })).toBe('/run/herdr/test.sock');
  });

  test.each([
    ['unset', {}],
    ['empty', { HERDR_SOCKET_PATH: '' }],
    ['only other herdr vars set', { HOME: '/Users/x', HERDR_PANE_ID: 'p1' }],
  ])('throws Error code HERDR_NO_SOCKET when %s (no default path is guessed)', (_label, env) => {
    const err = thrownError(() => resolveSocketPath(env));
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('HERDR_NO_SOCKET');
  });

  test('reads process.env when called without an argument', () => {
    process.env.HERDR_SOCKET_PATH = '/tmp/from-process-env.sock';
    expect(resolveSocketPath()).toBe('/tmp/from-process-env.sock');
  });
});

describe('resolveHerdrBin', () => {
  test('returns HERDR_BIN_PATH when non-empty', () => {
    expect(resolveHerdrBin({ HERDR_BIN_PATH: '/opt/herdr/bin/herdr' })).toBe('/opt/herdr/bin/herdr');
  });

  test.each([
    ['unset', {}],
    ['empty', { HERDR_BIN_PATH: '' }],
  ])('returns "herdr" (PATH lookup) when HERDR_BIN_PATH is %s', (_label, env) => {
    expect(resolveHerdrBin(env)).toBe('herdr');
  });

  test('reads process.env when called without an argument', () => {
    expect(resolveHerdrBin()).toBe('herdr');
    process.env.HERDR_BIN_PATH = '/opt/x/herdr';
    expect(resolveHerdrBin()).toBe('/opt/x/herdr');
  });
});

describe('herdr binary is spawned only through resolveHerdrBin', () => {
  // Catches a literal 'herdr' as the first argument of a spawn/exec call.
  // A binary name held in a variable is not detectable here.
  const SPAWN_LITERAL = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*['"`]herdr['"`]/;
  const libDir = path.join(REPO, 'lib');

  test('pattern control: catches literal spawns and ignores resolveHerdrBin calls', () => {
    expect(SPAWN_LITERAL.test("spawnSync('herdr', ['ping'])")).toBe(true);
    expect(SPAWN_LITERAL.test('execFile(\n  "herdr",')).toBe(true);
    expect(SPAWN_LITERAL.test('spawnSync(resolveHerdrBin(env), [])')).toBe(false);
  });

  test('no existing lib/herdr-*.js file spawns a literal herdr binary', () => {
    const herdrFiles = fs.readdirSync(libDir).filter((f) => /^herdr-.*\.js$/.test(f));
    const offenders = herdrFiles.filter((f) => SPAWN_LITERAL.test(fs.readFileSync(path.join(libDir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('readRunnerBackend (rex)', () => {
  const writeRunner = (dir, text) => fs.writeFileSync(path.join(dir, 'runner.json'), text);
  const writeMarker = (dir, text) => fs.writeFileSync(path.join(dir, 'backend'), text);

  test('"rex" when runner.json.backend is "rex"', () => {
    writeRunner(tmpDir, JSON.stringify({ pid: 1, backend: 'rex', block_id: 'block:1' }));
    expect(readRunnerBackend(tmpDir)).toBe('rex');
  });

  test('"rex" from the marker alone (runner.json deleted by a clean exit)', () => {
    writeMarker(tmpDir, 'rex\n');
    expect(readRunnerBackend(tmpDir)).toBe('rex');
  });

  test('marker "rex" wins over a runner.json that says tmux', () => {
    writeMarker(tmpDir, 'rex\n');
    writeRunner(tmpDir, JSON.stringify({ pid: 1, backend: 'tmux' }));
    expect(readRunnerBackend(tmpDir)).toBe('rex');
  });

  test('"tmux" for a junk runner.json backend such as "Rex"', () => {
    writeRunner(tmpDir, JSON.stringify({ backend: 'Rex' }));
    expect(readRunnerBackend(tmpDir)).toBe('tmux');
  });
});

describe('resolveBackend', () => {
  test('M1: ADVISOR_TMUX=1 wins over rex; ADVISOR_TMUX_MULTIPLEX (layout flag) does not', () => {
    expect(resolveBackend({ ADVISOR_TMUX_MULTIPLEX: '1' }, { rexAvailable: true })).toBe('rex');
    expect(resolveBackend({ ADVISOR_TMUX_MULTIPLEX: '1', ADVISOR_BACKEND: 'tmux' }, { rexAvailable: true })).toBe('tmux');
    expect(resolveBackend({ ADVISOR_TMUX: '1' }, { rexAvailable: true })).toBe('tmux');
    expect(resolveBackend({ ADVISOR_TMUX_MULTIPLEX: '1', ADVISOR_BACKEND: 'rex' }, { rexAvailable: true })).toBe('rex');
    expect(resolveBackend({ ADVISOR_TMUX_MULTIPLEX: '0' }, { rexAvailable: true })).toBe('rex');
  });

  const HERDR_ON = { ADVISOR_HERDR: '1', HERDR_ENV: '1' };

  test('herdr when herdr mode is on, even with ADVISOR_BACKEND=rex', () => {
    expect(resolveBackend({ ...HERDR_ON, ADVISOR_BACKEND: 'rex' }, { rexAvailable: true })).toBe('herdr');
  });

  test('rex when the rex binary is available and nothing is set', () => {
    expect(resolveBackend({}, { rexAvailable: true })).toBe('rex');
  });

  test('tmux when the rex binary is absent and nothing is set', () => {
    expect(resolveBackend({}, { rexAvailable: false })).toBe('tmux');
  });

  test.each([
    ['tmux', true, 'tmux'],
    ['tmux', false, 'tmux'],
    ['rex', true, 'rex'],
    ['rex', false, 'rex'],
  ])('ADVISOR_BACKEND=%s with rexAvailable=%j resolves to %s', (value, rexAvailable, expected) => {
    expect(resolveBackend({ ADVISOR_BACKEND: value }, { rexAvailable })).toBe(expected);
  });

  test('ADVISOR_BACKEND=herdr without herdr mode falls back to tmux, not rex', () => {
    expect(resolveBackend({ ADVISOR_BACKEND: 'herdr' }, { rexAvailable: true })).toBe('tmux');
  });

  test('an unknown ADVISOR_BACKEND value is ignored', () => {
    expect(resolveBackend({ ADVISOR_BACKEND: 'screen' }, { rexAvailable: true })).toBe('rex');
    expect(resolveBackend({ ADVISOR_BACKEND: 'screen' }, { rexAvailable: false })).toBe('tmux');
  });
});

describe('resolveRexBin', () => {
  const APP = '/Applications/Rex Beta.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';
  const only = (...paths) => (p) => paths.includes(p);

  test('ADVISOR_REX_BIN wins over REX_BIN_DIR and the app bundle', () => {
    expect(resolveRexBin({ ADVISOR_REX_BIN: '/opt/rex/rex', REX_BIN_DIR: '/x/bin' }, { exists: () => true })).toBe('/opt/rex/rex');
  });

  test('REX_BIN_DIR/rex is tried after ADVISOR_REX_BIN, then the app bundle', () => {
    expect(resolveRexBin({ ADVISOR_REX_BIN: '/gone/rex', REX_BIN_DIR: '/x/bin' }, { exists: only('/x/bin/rex', APP) })).toBe('/x/bin/rex');
    expect(resolveRexBin({ REX_BIN_DIR: '/x/bin' }, { exists: only(APP) })).toBe(APP);
  });

  test('null when no candidate exists', () => {
    expect(resolveRexBin({ ADVISOR_REX_BIN: '/gone/rex', REX_BIN_DIR: '/x/bin' }, { exists: () => false })).toBeNull();
  });

  test('never searches PATH: a rex on PATH is ignored', () => {
    expect(resolveRexBin({ PATH: '/usr/local/bin' }, { exists: only('/usr/local/bin/rex') })).toBeNull();
  });

  test('relative candidates are skipped', () => {
    expect(resolveRexBin({ ADVISOR_REX_BIN: 'rex' }, { exists: only('rex') })).toBeNull();
  });

  test('default exists check finds a real file passed as ADVISOR_REX_BIN', () => {
    const bin = path.join(tmpDir, 'rex');
    fs.writeFileSync(bin, '');
    expect(resolveRexBin({ ADVISOR_REX_BIN: bin })).toBe(bin);
  });
});

describe('rexGlobalArgs', () => {
  test('empty for the default server (autostart on)', () => {
    expect(rexGlobalArgs({})).toEqual([]);
    expect(rexGlobalArgs({ ADVISOR_REX_SERVER: '' })).toEqual([]);
  });

  test('isolated server disables autostart and pins the socket', () => {
    expect(rexGlobalArgs({ ADVISOR_REX_SERVER: '/tmp/rex.sock' })).toEqual(['--autostart=false', '-S', '/tmp/rex.sock']);
  });
});

describe('worker-backend CLI', () => {
  const run = (args, env) => spawnSync(process.execPath, [path.join(REPO, 'lib', 'worker-backend.js'), ...args], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });

  test('--print-backend prints the resolved backend', () => {
    const r = run(['--print-backend'], { ADVISOR_BACKEND: 'tmux' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('tmux');
  });

  test('--print-rex-bin prints the resolved binary', () => {
    const bin = path.join(tmpDir, 'rex');
    fs.writeFileSync(bin, '');
    const r = run(['--print-rex-bin'], { ADVISOR_REX_BIN: bin });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(bin);
  });
});
