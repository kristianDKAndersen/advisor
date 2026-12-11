import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { injectWorkerHooks } from '../lib/summon.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const HOOK = path.join(REPO_ROOT, 'lib', 'hooks', 'agents-md-context.js');

function runHook(stdin, env = {}) {
  return spawnSync('node', [HOOK], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, INBOX: '', ...env },
  });
}

function makeInput(tool_name, file_path, session_id, hook_event_name) {
  return JSON.stringify({ tool_name, tool_input: { file_path }, ...(session_id ? { session_id } : {}), ...(hook_event_name ? { hook_event_name } : {}) });
}

const post = (tool, file, sid, env) => runHook(makeInput(tool, file, sid, 'PostToolUse'), env);
const seenFiles = (dir) => fs.readdirSync(dir).filter(f => f.startsWith('agents-md-seen-'));

describe('agents-md-context hook — CLI', () => {
  let tmpDir;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-md-ctx-'));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // (a) nearest AGENTS.md wins when several exist up the chain
  test('(a) nearest AGENTS.md wins over ancestor when both exist', () => {
    const aDir = path.join(tmpDir, 'a');
    const bDir = path.join(tmpDir, 'a', 'b');
    const cDir = path.join(tmpDir, 'a', 'b', 'c');
    fs.mkdirSync(cDir, { recursive: true });
    fs.writeFileSync(path.join(aDir, 'AGENTS.md'), '# root agents\n');
    fs.writeFileSync(path.join(bDir, 'AGENTS.md'), '# b agents — closest\n');
    const fooPath = path.join(cDir, 'foo.js');
    fs.writeFileSync(fooPath, 'const x = 1;\n');

    const r = runHook(makeInput('Edit', fooPath), { REPO: tmpDir });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.additionalContext).toContain('b agents — closest');
    expect(out.hookSpecificOutput.additionalContext).not.toContain('root agents');
  });

  // (b) no AGENTS.md anywhere = empty stdout + exit 0
  test('(b) no AGENTS.md anywhere produces empty stdout and exits 0', () => {
    const emptyDir = path.join(tmpDir, 'empty', 'sub');
    fs.mkdirSync(emptyDir, { recursive: true });
    const fooPath = path.join(emptyDir, 'file.ts');
    fs.writeFileSync(fooPath, 'export {};\n');

    const r = runHook(makeInput('Write', fooPath), { REPO: path.join(tmpDir, 'empty') });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  // (c) non-Edit tool = ignored (empty stdout, exit 0)
  test('(c) non-Edit tool (Bash) produces empty stdout and exits 0', () => {
    const r = runHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
      { REPO: tmpDir }
    );
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  // (d) additionalContext contains the file's text
  test('(d) additionalContext contains the exact contents of the nearest AGENTS.md', () => {
    const dDir = path.join(tmpDir, 'd');
    fs.mkdirSync(dDir, { recursive: true });
    const agentsMdContent = '# D module\nsome rule here\n';
    fs.writeFileSync(path.join(dDir, 'AGENTS.md'), agentsMdContent);
    const filePath = path.join(dDir, 'mod.js');
    fs.writeFileSync(filePath, 'module.exports = {};\n');

    const r = runHook(makeInput('Edit', filePath), { REPO: tmpDir });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.additionalContext).toContain(agentsMdContent);
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  });

  // NotebookEdit is also a covered tool
  test('NotebookEdit triggers AGENTS.md injection', () => {
    const eDir = path.join(tmpDir, 'e');
    fs.mkdirSync(eDir, { recursive: true });
    fs.writeFileSync(path.join(eDir, 'AGENTS.md'), '# notebook zone\n');
    const nbPath = path.join(eDir, 'analysis.ipynb');
    fs.writeFileSync(nbPath, '{}');

    const r = runHook(makeInput('NotebookEdit', nbPath), { REPO: tmpDir });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.additionalContext).toContain('notebook zone');
  });

  test('Read tool is ignored (not an edit tool)', () => {
    const r = runHook(
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/tmp/foo.js' } }),
      { REPO: tmpDir }
    );
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  test('hook never exits non-zero even on malformed input', () => {
    const r = runHook('not json at all', { REPO: tmpDir });
    expect(r.status).toBe(0);
  });
});

describe('agents-md-context hook — once per worker session (M-4)', () => {
  let tmpDir;
  beforeAll(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-md-once-')); });
  afterAll(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  test('injects an AGENTS.md once, then again after the seen-list is cleared', () => {
    const chan = path.join(tmpDir, 'chan');
    fs.mkdirSync(chan);
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# once rules\n');
    const file = path.join(tmpDir, 'x.js');
    const env = { REPO: tmpDir, INBOX: path.join(chan, 'inbox.jsonl') };

    const first = runHook(makeInput('Edit', file, 'sess-1'), env);
    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toContain('once rules');
    post('Edit', file, 'sess-1', env);
    const second = runHook(makeInput('Write', file, 'sess-1'), env);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe('');

    fs.rmSync(path.join(chan, 'agents-md-seen-sess-1.json'));
    const third = runHook(makeInput('Edit', file, 'sess-1'), env);
    expect(JSON.parse(third.stdout).hookSpecificOutput.additionalContext).toContain('once rules');
  });

  test('a different session_id re-injects the same AGENTS.md; a missing session_id never dedupes', () => {
    const chan = path.join(tmpDir, 'chan-sid');
    fs.mkdirSync(chan);
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# once rules\n');
    const file = path.join(tmpDir, 'z.js');
    const env = { REPO: tmpDir, INBOX: path.join(chan, 'inbox.jsonl') };
    const inject = (sid) => runHook(makeInput('Edit', file, sid), env).stdout;

    expect(inject('sess-a')).toContain('once rules');
    post('Edit', file, 'sess-a', env);
    expect(inject('sess-a')).toBe('');
    expect(inject('sess-b')).toContain('once rules');
    expect(inject(undefined)).toContain('once rules');
    expect(inject(undefined)).toContain('once rules');
  });

  test('session_id is sanitized so it cannot escape the channel dir', () => {
    const chan = path.join(tmpDir, 'chan-san');
    fs.mkdirSync(chan);
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# once rules\n');
    const env = { REPO: tmpDir, INBOX: path.join(chan, 'inbox.jsonl') };
    post('Edit', path.join(tmpDir, 'w.js'), '../../evil', env);
    expect(fs.readdirSync(chan).filter(f => f.startsWith('agents-md-seen-') && f.endsWith('.json')).length).toBe(1);
    expect(fs.readdirSync(chan).some(f => f.endsWith('.tmp'))).toBe(false);
  });

  test('a corrupt seen-list does not suppress injection', () => {
    const chan = path.join(tmpDir, 'chan2');
    fs.mkdirSync(chan);
    fs.writeFileSync(path.join(chan, 'agents-md-seen-sess-1.json'), '{"not":"an array"}');
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# once rules\n');
    const r = runHook(makeInput('Edit', path.join(tmpDir, 'y.js'), 'sess-1'), { REPO: tmpDir, INBOX: path.join(chan, 'inbox.jsonl') });
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('once rules');
  });
});

describe('agents-md-context hook — marked seen only after the tool ran', () => {
  let tmpDir;
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-md-post-'));
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# post rules\n');
  });
  afterAll(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const setup = (name) => {
    const chan = path.join(tmpDir, name);
    fs.mkdirSync(chan);
    return { chan, file: path.join(tmpDir, 'f.js'), env: { REPO: tmpDir, INBOX: path.join(chan, 'inbox.jsonl') } };
  };

  test('PreToolUse injects but writes no seen file', () => {
    const { chan, file, env } = setup('c1');
    const r = runHook(makeInput('Edit', file, 's1', 'PreToolUse'), env);
    expect(r.stdout).toContain('post rules');
    expect(seenFiles(chan)).toEqual([]);
  });

  test('Pre with no Post (sibling block), then Pre again: injects again', () => {
    const { file, env } = setup('c2');
    expect(runHook(makeInput('Edit', file, 's1', 'PreToolUse'), env).stdout).toContain('post rules');
    expect(runHook(makeInput('Edit', file, 's1', 'PreToolUse'), env).stdout).toContain('post rules');
  });

  test('Pre, Post, Pre: second Pre is silent', () => {
    const { file, env } = setup('c3');
    expect(runHook(makeInput('Edit', file, 's1', 'PreToolUse'), env).stdout).toContain('post rules');
    const p = post('Edit', file, 's1', env);
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('');
    expect(runHook(makeInput('Edit', file, 's1', 'PreToolUse'), env).stdout).toBe('');
  });

  test('PostToolUse without INBOX or session_id: exit 0, no file, no stdout', () => {
    const { chan, file, env } = setup('c4');
    const noInbox = post('Edit', file, 's1', { REPO: tmpDir });
    const noSid = post('Edit', file, undefined, env);
    for (const r of [noInbox, noSid]) {
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
    expect(seenFiles(chan)).toEqual([]);
  });
});

describe('injectWorkerHooks — agents-md-context wiring', () => {
  test('injectWorkerHooks has a PostToolUse Edit|Write entry for agents-md-context.js', () => {
    const entry = (injectWorkerHooks({}).PostToolUse || []).find(e =>
      e.matcher === 'Edit|Write' &&
      e.hooks.some(h => h.type === 'command' && h.command === 'node $ADV/lib/hooks/agents-md-context.js')
    );
    expect(entry).toBeDefined();
  });

  // (e) injectWorkerHooks includes the Edit|Write entry for agents-md-context
  test('(e) injectWorkerHooks includes an Edit|Write PreToolUse entry for agents-md-context.js', () => {
    const hooks = injectWorkerHooks({});
    const editWriteEntry = (hooks.PreToolUse || []).find(entry =>
      entry.matcher === 'Edit|Write' &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some(h => typeof h.command === 'string' && h.command.includes('agents-md-context.js'))
    );
    expect(editWriteEntry).toBeDefined();
  });

  test('worker PreCompact has no compactor.js entry', () => {
    const cmds = (injectWorkerHooks({}).PreCompact || []).flatMap(e => e.hooks.map(h => h.command));
    expect(cmds.length).toBeGreaterThan(0);
    expect(cmds.some(c => c.includes('compactor.js'))).toBe(false);
  });

  test('PreCompact command deletes agents-md-seen-*.json when INBOX is set, exits 0 when unset', () => {
    const cmd = injectWorkerHooks({}).PreCompact.flatMap(e => e.hooks.map(h => h.command)).find(c => c.includes('agents-md-seen'));
    expect(cmd).toBeDefined();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-md-precompact-'));
    try {
      for (const f of ['agents-md-seen-a.json', 'agents-md-seen-b.json']) fs.writeFileSync(path.join(dir, f), '[]');
      fs.writeFileSync(path.join(dir, 'inbox.jsonl'), '');
      const set = spawnSync('bash', ['-c', cmd], { env: { ...process.env, INBOX: path.join(dir, 'inbox.jsonl') } });
      expect(set.status).toBe(0);
      expect(fs.readdirSync(dir).sort()).toEqual(['inbox.jsonl']);
      const env = { ...process.env };
      delete env.INBOX;
      expect(spawnSync('bash', ['-c', cmd], { env }).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('(e) agents-md-context entry uses node command and type:command', () => {
    const hooks = injectWorkerHooks({});
    const entry = (hooks.PreToolUse || []).find(e =>
      e.matcher === 'Edit|Write' &&
      e.hooks.some(h => h.command && h.command.includes('agents-md-context.js'))
    );
    expect(entry).toBeDefined();
    const cmd = entry.hooks.find(h => h.command && h.command.includes('agents-md-context.js'));
    expect(cmd.type).toBe('command');
    expect(cmd.command).toContain('node');
    expect(cmd.command).toContain('$ADV');
  });
});
