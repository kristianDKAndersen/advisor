#!/usr/bin/env node
// PreToolUse hook: block Edit/Write/NotebookEdit and heuristic Bash writes (redirect, tee, cp/mv, sed -i,
// perl -i) into <runs>/<sid>/workspace/; eval and variables are not parsed. A path matches lexically or by
// realpath, case-folded on darwin. Exit 2 blocks; Claude reads the reason from stderr only.
// Known bypasses: bash -c/sh -c strings, xargs, env -i, install, rsync, dd of=, touch, ln, git -C <ws> apply.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const fold = s => (process.platform === 'darwin' ? s.toLowerCase() : s);

function canon(p) {
  const abs = path.resolve(p);
  const rest = [];
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* try the parent */ }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    rest.push(path.basename(cur));
    cur = parent;
  }
}

const under = (target, root) => {
  if (!target.startsWith(root + path.sep)) return false;
  const parts = target.slice(root.length + 1).split(path.sep);
  return parts.length >= 2 && parts[0] !== '' && parts[1] === 'workspace';
};

// Lexical OR canonical: runs/<sid>/workspace is a symlink to a slot outside runs/, so realpath alone misses it.
function inWorkspace(p, runsRoot, cwd) {
  const expanded = p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
  const abs = path.resolve(cwd, expanded);
  return under(fold(abs), fold(path.resolve(runsRoot))) || under(fold(canon(abs)), fold(canon(runsRoot)));
}

// Splits a command into words and operators; quotes and backslashes are removed from words.
function tokenize(cmd) {
  const toks = [];
  const pending = [];
  let w = null;
  let i = 0;
  const flush = () => { if (w !== null) { toks.push({ w }); w = null; } };
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      const end = j < 0 ? cmd.length : j;
      w = (w || '') + cmd.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      w = w || '';
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) i++;
        w += cmd[i];
      }
      i++;
    } else if (c === '\\') {
      w = (w || '') + (cmd[i + 1] || '');
      i += 2;
    } else if (c === ' ' || c === '\t') {
      flush();
      i++;
    } else if (c === '>' || (c === '&' && cmd[i + 1] === '>')) {
      if (w !== null && /^\d+$/.test(w)) w = null; else flush();
      i += c === '&' ? 2 : 1;
      if (cmd[i] === '>' || cmd[i] === '|') i++;
      const dup = c === '>' && cmd[i] === '&';
      if (dup) i++;
      toks.push({ op: 'redir', dup });
    } else if (c === '<') {
      flush();
      const start = i;
      while (cmd[i] === '<') i++;
      toks.push({ op: 'in' });
      if (i - start === 2) {
        const strip = cmd[i] === '-';
        if (strip) i++;
        while (cmd[i] === ' ' || cmd[i] === '\t') i++;
        let delim = '';
        for (let q = null; i < cmd.length; i++) {
          const d = cmd[i];
          if (q) { if (d === q) q = null; else delim += d; } else if (d === "'" || d === '"') q = d;
          else if (d === '\\') delim += cmd[++i] || '';
          else if (/[\s;|&<>()]/.test(d)) break;
          else delim += d;
        }
        toks.push({ w: delim });
        pending.push({ delim, strip });
      }
    } else if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '`') {
      flush();
      toks.push(c === '(' || c === ')' ? { op: 'sep', paren: c } : { op: 'sep' });
      i++;
      if (c === '\n') {
        for (const { delim, strip } of pending.splice(0)) {
          while (i < cmd.length) {
            let e = cmd.indexOf('\n', i);
            if (e < 0) e = cmd.length;
            const line = cmd.slice(i, e);
            i = Math.min(e + 1, cmd.length);
            if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
          }
        }
      }
    } else {
      w = (w || '') + c;
      i++;
    }
  }
  flush();
  return toks;
}

const WRAPPERS = new Set(['sudo', 'command', 'exec', 'nohup', 'time', 'env']);
const perlInPlace = a => {
  if (!/^-[^-]/.test(a)) return false;
  for (const ch of a.slice(1)) {
    if (ch === 'i') return true;
    if ('eEIMmFCdDVx'.includes(ch)) return false;
  }
  return false;
};

function commandTargets(words) {
  while (words.length && (WRAPPERS.has(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]))) words = words.slice(1);
  if (!words.length) return [];
  const args = words.slice(1);
  const plain = args.filter(a => !a.startsWith('-'));
  switch (path.basename(words[0])) {
    case 'tee': return plain;
    case 'sed': return args.some(a => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place')) ? plain : [];
    case 'perl': return args.some(perlInPlace) ? plain : [];
    case 'cp': case 'mv': {
      const t = args.findIndex(a => a === '-t' || a === '--target-directory');
      const eq = args.find(a => a.startsWith('--target-directory='));
      if (t >= 0 && args[t + 1] !== undefined) return [args[t + 1]];
      if (eq) return [eq.slice('--target-directory='.length)];
      return plain.length ? [plain[plain.length - 1]] : [];
    }
    default: return [];
  }
}

// cd is tracked across segments; a ( ... ) group restores cwd on exit.
function bashWriteTargets(command, cwd) {
  const targets = [];
  const saved = [];
  let words = [];
  const abs = t => path.resolve(cwd, t === '~' || t.startsWith('~/') ? path.join(os.homedir(), t.slice(1)) : t);
  const done = () => {
    if (words[0] === 'cd' && words[1] && words[1] !== '-') cwd = abs(words[1]);
    targets.push(...commandTargets(words).map(abs));
    words = [];
  };
  const toks = tokenize(command);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.op === 'sep') {
      done();
      if (t.paren === '(') saved.push(cwd);
      else if (t.paren === ')' && saved.length) cwd = saved.pop();
    } else if (t.op === 'redir' || t.op === 'in') {
      const next = toks[k + 1];
      if (next && next.w !== undefined) {
        k++;
        if (t.op === 'redir' && !(t.dup && /^(\d+|-)$/.test(next.w))) targets.push(abs(next.w));
      }
    } else words.push(t.w);
  }
  done();
  return targets;
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  let msg;
  try { msg = JSON.parse(raw); } catch { process.exit(0); }

  const { tool_name } = msg || {};
  const input = (msg && msg.tool_input) || {};
  const cwd = msg && typeof msg.cwd === 'string' && msg.cwd ? msg.cwd : process.cwd();
  let targets = [];
  if (tool_name === 'Edit' || tool_name === 'Write') targets = [input.file_path];
  else if (tool_name === 'NotebookEdit') targets = [input.notebook_path];
  else if (tool_name === 'Bash' && typeof input.command === 'string') targets = bashWriteTargets(input.command, cwd);
  targets = targets.filter(t => typeof t === 'string' && t);
  if (!targets.length) process.exit(0);

  const runsRoot = process.env.ADVISOR_RUNS_ROOT || path.join(os.homedir(), '.advisor', 'runs');
  let hit;
  try { hit = targets.find(t => inWorkspace(t, runsRoot, cwd)); } catch { process.exit(0); }

  if (hit) {
    process.stderr.write(
      `workspace-guard: blocked ${tool_name} to ephemeral workspace path: ${hit}\n` +
      `Worker workspaces under ${runsRoot}/<sid>/workspace/ are ephemeral and must not be edited directly.\n` +
      `Write deliverables to $OUTPUT_DIR instead.\n`
    );
    process.exit(2);
  }

  process.exit(0);
});
