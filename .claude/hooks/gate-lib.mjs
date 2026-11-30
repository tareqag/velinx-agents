// Pure helpers for gate.mjs: work out whether a shell command ships to production,
// and which repo + commit it ships. No network here; git/gh are called through `run`.

import path from 'node:path';

export const PROTECTED = new Set(['main', 'master']);

/**
 * "https://github.com/TareqAG/velinx-hub.git", "git@github.com:tareqag/velinx-hub" -> "tareqag/velinx-hub".
 * Anything else (a local test remote) is trimmed, slash-normalised and lower-cased.
 * Keep in step with normalizeRepo in velinx-hub/lib/gates.ts.
 */
export function normalizeRepo(s) {
  let v = String(s).trim().replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  const m = /github\.com[:/]+([^/]+\/[^/]+)$/.exec(v);
  if (m) v = m[1];
  return v;
}

/** Git Bash paths (/c/Users/x) -> C:/Users/x on Windows, so path.resolve understands them. */
export function hostPath(p) {
  if (process.platform === 'win32') {
    const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (m) return `${m[1].toUpperCase()}:${m[2] ?? '/'}`;
  }
  if (p === '~' || p.startsWith('~/')) return path.join(process.env.HOME || process.env.USERPROFILE || '', p.slice(1));
  return p;
}

function resolveDir(cwd, p) {
  return path.resolve(cwd, hostPath(p));
}

/**
 * Splits a shell line into simple commands (arrays of words). Handles quotes and backslash escapes.
 * Separators: ; && || | & newline ( ) and backticks. Deliberately loose: when in doubt it finds
 * more commands, not fewer, since a false match only costs a block message.
 */
export function splitCommands(cmd) {
  const segs = [];
  let words = [];
  let cur = '';
  let has = false;
  const endWord = () => {
    if (has) words.push(cur);
    cur = '';
    has = false;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; ) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      const e = j < 0 ? cmd.length : j;
      cur += cmd.slice(i + 1, e);
      has = true;
      i = e + 1;
    } else if (c === '"') {
      i++;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1])) {
          cur += cmd[i + 1];
          i += 2;
        } else {
          cur += cmd[i++];
        }
      }
      i++;
      has = true;
    } else if (c === '\\' && i + 1 < cmd.length) {
      if (cmd[i + 1] !== '\n') {
        cur += cmd[i + 1];
        has = true;
      }
      i += 2;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if ('\n;&|()`'.includes(c)) {
      endSeg();
      i++;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  endSeg();
  return segs;
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'nice', 'call']);
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const POWERSHELLS = new Set(['pwsh', 'powershell']);

function prog(word) {
  return path
    .basename(word.replace(/\\/g, '/'))
    .replace(/(.)@.*$/, '$1') // npx vercel@latest -> vercel
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
}

/** Drops env assignments (FOO=1), wrappers (sudo, env) and redirections from the front of a command. */
function strip(words) {
  let w = words.filter((x) => !/^\d*[<>]/.test(x));
  while (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || WRAPPERS.has(prog(w[0])))) w = w.slice(1);
  return w;
}

function takesValue(word, list) {
  return list.includes(word);
}

function parseGit(args, cwd) {
  let i = 0;
  // git global options before the subcommand
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C') {
      cwd = resolveDir(cwd, args[i + 1] ?? '.');
      i += 2;
    } else if (takesValue(a, ['-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])) {
      i += 2;
    } else {
      i++;
    }
  }
  if (args[i] !== 'push') return null;
  const rest = args.slice(i + 1);
  const out = { kind: 'git-push', cwd, remote: null, refspecs: [], all: false, del: false };
  const pos = [];
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    if (a === '--') {
      pos.push(...rest.slice(j + 1));
      break;
    }
    if (a === '--all' || a === '--branches' || a === '--mirror') out.all = true;
    else if (a === '--delete' || a === '-d') out.del = true;
    else if (takesValue(a, ['--repo', '-o', '--push-option', '--receive-pack', '--exec'])) j++;
    else if (a.startsWith('--repo=')) out.remote = a.slice(7);
    else if (a.startsWith('-')) continue;
    else pos.push(a);
  }
  if (pos.length) out.remote = pos[0];
  out.refspecs = pos.slice(1);
  return out;
}

function parseGh(args, cwd) {
  if (args[0] !== 'pr' || args[1] !== 'merge') return null;
  const out = { kind: 'gh-merge', cwd, selector: null, repo: null };
  const rest = args.slice(2);
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    if (a === '-R' || a === '--repo') out.repo = rest[++j] ?? null;
    else if (a.startsWith('--repo=')) out.repo = a.slice(7);
    else if (takesValue(a, ['-b', '--body', '-F', '--body-file', '-t', '--subject', '--match-head-commit', '-A', '--author-email'])) j++;
    else if (a.startsWith('-')) continue;
    else if (out.selector == null) out.selector = a;
  }
  return out;
}

function parseVercel(args, cwd) {
  let prod = false;
  let promote = false;
  let sub = null;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '--prod' || a === '--prod=true' || a === '--production') prod = true;
    else if (a === '--target') {
      if ((args[j + 1] ?? '').toLowerCase() === 'production') prod = true;
      j++;
    } else if (a.toLowerCase() === '--target=production') prod = true;
    else if (a === '--cwd') cwd = resolveDir(cwd, args[++j] ?? '.');
    else if (a.startsWith('--cwd=')) cwd = resolveDir(cwd, a.slice(6));
    else if (takesValue(a, ['-t', '--token', '-S', '--scope', '--team', '-e', '--env', '-b', '--build-env', '-m', '--meta', '-A', '--local-config', '-Q', '--global-config', '--regions', '--archive'])) j++;
    else if (a.startsWith('-')) continue;
    else if (sub == null) sub = a;
  }
  if (sub === 'promote') promote = true;
  if (!prod && !promote) return null;
  return { kind: 'vercel', cwd, promote };
}

/**
 * Finds every production-shipping command in a shell line.
 * Returns [{ kind: 'git-push' | 'gh-merge' | 'vercel', cwd, ... }]. Pushes are filtered later,
 * once we know which branches they target.
 */
export function findShips(command, startCwd, depth = 0) {
  const found = [];
  let cwd = startCwd;
  for (const raw of splitCommands(command)) {
    const words = strip(raw);
    if (!words.length) continue;
    const p = prog(words[0]);
    const args = words.slice(1);

    if (CD.has(p)) {
      const target = args.find((a) => !a.startsWith('-'));
      cwd = target ? resolveDir(cwd, target) : cwd;
      continue;
    }
    if (depth < 3 && SHELLS.has(p)) {
      const k = args.indexOf('-c');
      if (k >= 0 && args[k + 1]) found.push(...findShips(args[k + 1], cwd, depth + 1));
      continue;
    }
    if (depth < 3 && POWERSHELLS.has(p)) {
      const k = args.findIndex((a) => /^-(c|command)$/i.test(a));
      if (k >= 0 && args[k + 1]) found.push(...findShips(args.slice(k + 1).join(' '), cwd, depth + 1));
      continue;
    }

    let tool = p;
    let targs = args;
    if (['npx', 'bunx', 'pnpx'].includes(p)) {
      const k = args.findIndex((a) => !a.startsWith('-'));
      tool = k >= 0 ? prog(args[k]) : '';
      targs = args.slice(k + 1);
    } else if (['pnpm', 'yarn', 'npm', 'bun'].includes(p) && ['dlx', 'exec', 'x'].includes(args[0])) {
      const k = args.slice(1).findIndex((a) => !a.startsWith('-')) + 1;
      tool = k > 0 ? prog(args[k]) : '';
      targs = args.slice(k + 1);
    }

    let hit = null;
    if (tool === 'git') hit = parseGit(targs, cwd);
    else if (tool === 'gh') hit = parseGh(targs, cwd);
    else if (tool === 'vercel') hit = parseVercel(targs, cwd);
    if (hit) found.push(hit);
  }
  return found;
}

/** Quick text check used if parsing itself throws: anything that smells like shipping is treated as shipping. */
export function looksLikeShip(command) {
  return /\bgit\b[\s\S]*\bpush\b|\bgh\b[\s\S]*\bmerge\b|\bvercel\b[\s\S]*(--prod|--target[ =]production|promote)/i.test(command);
}

/**
 * For a git push, the refs it would update on protected branches.
 * `git` is (args) => stdout string; throws on failure.
 * Returns [{ ref: 'main', src: '<ref to rev-parse>' }].
 */
export function protectedTargets(hit, git) {
  const current = () => {
    try {
      return git(['symbolic-ref', '--short', '-q', 'HEAD']).trim();
    } catch {
      return '';
    }
  };
  const out = [];
  if (hit.all) {
    for (const b of PROTECTED) {
      try {
        git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]);
        out.push({ ref: b, src: `refs/heads/${b}` });
      } catch {
        /* branch doesn't exist locally */
      }
    }
    return out;
  }
  if (hit.refspecs.length === 0) {
    // Plain `git push` / `git push origin`: pushes the current branch to its upstream (or same name).
    const cur = current();
    let dest = cur;
    try {
      const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim();
      if (up) dest = up.slice(up.indexOf('/') + 1);
    } catch {
      /* no upstream */
    }
    if (PROTECTED.has(dest) || PROTECTED.has(cur)) out.push({ ref: dest || cur, src: 'HEAD' });
    return out;
  }
  for (let spec of hit.refspecs) {
    spec = spec.replace(/^\+/, '');
    if (spec.startsWith('refs/tags/') || spec === '--tags') continue;
    let src;
    let dst;
    const k = spec.indexOf(':');
    if (k >= 0) {
      src = spec.slice(0, k);
      dst = spec.slice(k + 1);
    } else {
      src = spec;
      dst = spec === 'HEAD' || spec === '@' ? current() : spec;
    }
    dst = dst.replace(/^refs\/heads\//, '');
    if (!PROTECTED.has(dst)) continue;
    if (hit.del || src === '') out.push({ ref: dst, src: null, deleting: true });
    else out.push({ ref: dst, src });
  }
  return out;
}
