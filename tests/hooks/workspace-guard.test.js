import { test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

const ADVISOR_ROOT = path.resolve(import.meta.dir, '../..');
const HOOK_JS = path.join(ADVISOR_ROOT, '.claude', 'hooks', 'workspace-guard.js');

let tmpDir;
let fakeRunsRoot;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-guard-test-'));
  // Create a fake runs root with a session workspace subdir
  fakeRunsRoot = path.join(tmpDir, 'runs');
  fs.mkdirSync(path.join(fakeRunsRoot, 'sess-abc123', 'workspace'), { recursive: true });
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ────────────────────────────────────────────────────────────────────────────
// WG1: workspace-guard.js
// ────────────────────────────────────────────────────────────────────────────

test('WG1: Edit targeting workspace path is blocked with refusal on stderr (WG-1.1)', () => {
  const targetPath = path.join(fakeRunsRoot, 'sess-abc123', 'workspace', 'foo.js');
  const input = JSON.stringify({
    tool_name: 'Edit',
    tool_input: { file_path: targetPath }
  });

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot }
  });

  // Must block with documented PreToolUse blocking exit code (2)
  expect(result.status).toBe(2);
  // Claude reads an exit-2 block reason from stderr only
  expect(result.stderr).toBeTruthy();
  expect(result.stderr.trim().length).toBeGreaterThan(0);
});

test('WG1: Write targeting workspace path is blocked with refusal on stderr (WG-1.2)', () => {
  const targetPath = path.join(fakeRunsRoot, 'sess-abc123', 'workspace', 'deep', 'nested', 'file.txt');
  const input = JSON.stringify({
    tool_name: 'Write',
    tool_input: { file_path: targetPath }
  });

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot }
  });

  expect(result.status).toBe(2);
  expect(result.stderr.trim().length).toBeGreaterThan(0);
});

test('WG1: file_path outside workspace prefix exits 0 silently (WG-1.3)', () => {
  const targetPath = path.join(fakeRunsRoot, 'sess-abc123', 'output', 'changes.md');
  const input = JSON.stringify({
    tool_name: 'Edit',
    tool_input: { file_path: targetPath }
  });

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot }
  });

  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
});

test('WG1: tool_name not Edit or Write exits 0 silently (WG-1.4)', () => {
  const targetPath = path.join(fakeRunsRoot, 'sess-abc123', 'workspace', 'foo.js');
  const input = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: `cat "${targetPath}"` }
  });

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot }
  });

  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
});

test('WG1: Read tool targeting workspace path exits 0 silently (WG-1.5)', () => {
  const targetPath = path.join(fakeRunsRoot, 'sess-abc123', 'workspace', 'foo.js');
  const input = JSON.stringify({
    tool_name: 'Read',
    tool_input: { file_path: targetPath }
  });

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot }
  });

  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
});

test('WG1: default ADVISOR_RUNS_ROOT used when env not set (WG-1.6)', () => {
  // A path that does NOT match the default ~/.advisor/runs/*/*/workspace/ pattern
  const innocuousPath = '/tmp/some-other-file.txt';
  const input = JSON.stringify({
    tool_name: 'Edit',
    tool_input: { file_path: innocuousPath }
  });

  const env = { ...process.env };
  delete env.ADVISOR_RUNS_ROOT;

  const result = spawnSync('node', [HOOK_JS], {
    input,
    encoding: 'utf8',
    env
  });

  expect(result.status).toBe(0);
});

// ────────────────────────────────────────────────────────────────────────────
// WG2/WG3: path aliases, NotebookEdit and Bash writes (W6)
// ────────────────────────────────────────────────────────────────────────────

let linkRoot;
beforeAll(() => {
  linkRoot = path.join(tmpDir, 'runs-link');
  fs.symlinkSync(fakeRunsRoot, linkRoot);
});

function runHook(tool_name, tool_input, extra = {}) {
  const { env, ...rest } = extra;
  return spawnSync('node', [HOOK_JS], {
    input: JSON.stringify({ tool_name, tool_input, ...rest }),
    encoding: 'utf8',
    env: { ...process.env, ADVISOR_RUNS_ROOT: fakeRunsRoot, ...env },
  });
}

const isDarwin = process.platform === 'darwin';
const wsFile = () => path.join(fakeRunsRoot, 'sess-abc123', 'workspace', 'foo.js');
const wsDir = () => path.join(fakeRunsRoot, 'sess-abc123', 'workspace');

// Each form maps the canonical workspace file path to the variants that must be blocked.
const FORMS = {
  dotdot: p => [p.replace('/sess-abc123/', '/other/../sess-abc123/'), p.replace('/runs/', '/runs/x/../')],
  case: p => [p.replace('/sess-abc123/workspace/', '/SESS-ABC123/WORKSPACE/')],
  alias: p => {
    const forms = [p.replace(fakeRunsRoot, linkRoot)];
    if (fs.existsSync('/private' + fakeRunsRoot)) forms.push('/private' + p);
    return forms;
  },
};

const sedPerl = p => [
  `sed -i 's/a/b/' ${p}`, `sed -i.bak -e 's/a/b/' ${p}`, `sed -Ei 's/a/b/' ${p}`,
  `perl -pi -e 's/a/b/' ${p}`, `perl -i.bak -pe 's/a/b/' ${p}`,
];
const bash = cmds => p => cmds(p).map(command => ['Bash', { command }]);
const ROWS = [
  ['Edit', ['WG-2.1b', 'WG-2.1c', 'WG-2.1d'], p => [['Edit', { file_path: p, old_string: 'a', new_string: 'b' }]]],
  ['Write', ['WG-2.2b', 'WG-2.2c', 'WG-2.2d'], p => [['Write', { file_path: p, content: 'x' }]]],
  ['NotebookEdit', ['WG-2.3a', 'WG-2.3b', 'WG-2.3c', 'WG-2.3d'], p => [['NotebookEdit', { notebook_path: p, new_source: 'x' }]]],
  ['redirect', ['WG-2.4a', 'WG-2.4b', 'WG-2.4c', 'WG-2.4d'], bash(p => [`echo hi > ${p}`, `echo hi >> '${p}'`, `echo hi>${p}`])],
  ['tee', ['WG-2.5a', 'WG-2.5b', 'WG-2.5c', 'WG-2.5d'], bash(p => [`echo hi | tee ${p}`, `echo hi | tee -a ${p}`, `echo hi | tee /tmp/ok ${p}`])],
  ['cp/mv', ['WG-2.6a', 'WG-2.6b', 'WG-2.6c', 'WG-2.6d'], bash(p => [`cp /tmp/a ${p}`, `mv /tmp/a ${p}`, `cp -t ${path.dirname(p)} /tmp/a`])],
  ['sed/perl -i', ['WG-2.7a', 'WG-2.7b', 'WG-2.7c', 'WG-2.7d'], bash(sedPerl)],
];
const FORM_KEYS = ['raw', 'dotdot', 'case', 'alias'];

for (const [row, ids, build] of ROWS) {
  const keys = FORM_KEYS.slice(FORM_KEYS.length - ids.length);
  keys.forEach((form, i) => {
    const t = form === 'case' && !isDarwin ? test.skip : test;
    t(`${ids[i]}: ${row} via ${form} path is blocked with reason on stderr`, () => {
      const variants = form === 'raw' ? [wsFile()] : FORMS[form](wsFile());
      for (const v of variants) {
        for (const [tool, input] of build(v)) {
          const r = runHook(tool, input);
          expect({ tool, input, status: r.status }).toEqual({ tool, input, status: 2 });
          expect(r.stderr).toContain('workspace-guard');
        }
      }
    });
  });
}

test('WG-2.8: tilde and cwd-relative Bash targets are blocked', () => {
  const home = runHook('Bash', { command: 'echo hi > ~/runs/sess-abc123/workspace/f' }, { env: { HOME: tmpDir } });
  expect(home.status).toBe(2);
  const rel = runHook('Bash', { command: 'echo hi > foo.js' }, { cwd: wsDir() });
  expect(rel.status).toBe(2);
});

test('WG-3.1: Bash reads from the workspace stay allowed', () => {
  const f = wsFile();
  const d = wsDir();
  const out = path.join(fakeRunsRoot, 'sess-abc123', 'output', 'changes.md');
  for (const command of [
    `cat ${f}`, `grep -rn foo ${d}`, `ls -la ${d}`, `cp ${f} /tmp/out.js`, `cp -t /tmp ${f}`,
    `cat ${f} > /tmp/out.txt`, `cat ${f} 2>&1`, `cat ${f} 2>/dev/null | head`,
    `sed 's/a/b/' ${f}`, `sed -n p ${f} | tee /tmp/o.txt`, `perl -ne 'print' ${f}`,
    `perl -MList::Util=sum -ne 'print' ${f}`, `diff ${f} ${out}`, `echo hi > ${out}`,
    `sed -i 's/a/b/' /tmp/x.txt`, `echo hi >> ${path.join(d + '-extra', 'f')}`,
  ]) {
    const r = runHook('Bash', { command });
    expect({ command, status: r.status, stderr: r.stderr }).toEqual({ command, status: 0, stderr: '' });
  }
});

test('WG-3.2: NotebookEdit and Edit outside the workspace stay allowed', () => {
  const outside = path.join(fakeRunsRoot, 'sess-abc123', 'output', 'n.ipynb');
  expect(runHook('NotebookEdit', { notebook_path: outside }).status).toBe(0);
  expect(runHook('Edit', { file_path: path.join(wsDir() + '-extra', 'f') }).status).toBe(0);
});

test('WG-3.3: Bash with missing command or malformed input exits 0', () => {
  expect(runHook('Bash', {}).status).toBe(0);
  const r = spawnSync('node', [HOOK_JS], { input: 'not json', encoding: 'utf8' });
  expect(r.status).toBe(0);
});

test('WG-2.9: relative Bash write after cd into the workspace is blocked, reads stay allowed', () => {
  const d = wsDir();
  for (const command of [`cd ${d} && echo hi > foo.js`, `cd ${d}; cp /tmp/a ./foo.js`, `cd ${d}/.. && tee workspace/foo.js`]) {
    expect({ command, status: runHook('Bash', { command }).status }).toEqual({ command, status: 2 });
  }
  for (const command of [`cd ${d} && cat foo.js > /tmp/o`, `cd ${d} && ls`, `cd /tmp && echo hi > foo.js`]) {
    expect({ command, status: runHook('Bash', { command }).status }).toEqual({ command, status: 0 });
  }
});

test('WG-2.10: workspace symlinked to a dir outside runs/ still blocks Edit, Write and Bash redirect', () => {
  const slot = path.join(tmpDir, 'slots', 'code-reviewer-1');
  fs.mkdirSync(slot, { recursive: true });
  fs.mkdirSync(path.join(fakeRunsRoot, 'sess-slot'), { recursive: true });
  fs.symlinkSync(slot, path.join(fakeRunsRoot, 'sess-slot', 'workspace'));
  const f = path.join(fakeRunsRoot, 'sess-slot', 'workspace', 'new.md');
  for (const [tool, input] of [
    ['Edit', { file_path: f, old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: f, content: 'x' }],
    ['Bash', { command: `echo hi > ${f}` }],
    ['Bash', { command: `echo hi | tee ${f}` }],
    ['Bash', { command: `cd ${path.dirname(f)} && echo hi > new.md` }],
    ['NotebookEdit', { notebook_path: f, new_source: 'x' }],
  ]) {
    const r = runHook(tool, input);
    expect({ tool, status: r.status }).toEqual({ tool, status: 2 });
    expect(r.stderr).toContain('workspace-guard');
  }
  expect(runHook('Write', { file_path: path.join(slot, 'new.md'), content: 'x' }).status).toBe(0);
});

test('WG-2.11: heredoc that writes into the workspace is blocked, also when more commands follow', () => {
  const f = wsFile();
  for (const command of [
    `cat > ${f} <<EOF\nhi\nEOF`,
    `cat <<'EOF' > ${f}\nhi\nEOF`,
    `cat > /tmp/b <<'EOF'\nit's\nEOF\necho hi > ${f}`,
  ]) {
    expect({ command, status: runHook('Bash', { command }).status }).toEqual({ command, status: 2 });
  }
});

test('WG-3.4: heredoc bodies that quote a workspace path are not parsed as commands', () => {
  const d = wsDir();
  for (const command of [
    `cat > /tmp/brief.md <<'EOF'\nWorker wrote -> ${d}/report.md\nEOF`,
    `cat > /tmp/brief.md <<EOF\ncp a.md ${d}/\nEOF`,
    `cat > /tmp/brief.md <<-"EOF"\n\techo hi > ${d}/x\n\tEOF`,
  ]) {
    expect({ command, status: runHook('Bash', { command }).status }).toEqual({ command, status: 0 });
  }
});

test('WG-3.5: cd inside a subshell does not leak into later commands', () => {
  const command = `(cd ${wsDir()} && git log -3); git diff > review.diff`;
  expect(runHook('Bash', { command }, { cwd: tmpDir }).status).toBe(0);
  expect(runHook('Bash', { command: `(cd ${wsDir()} && echo hi > review.diff)` }, { cwd: tmpDir }).status).toBe(2);
});
