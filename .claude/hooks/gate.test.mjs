// node --test .claude/hooks/
// Unit tests for the command parser, plus end-to-end runs of gate.mjs against throwaway
// local git repos and a fake hub. Nothing touches GitHub, Vercel or the real hub.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findShips, looksLikeShip, normalizeRepo, protectedTargets, splitCommands } from './gate-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = path.resolve('/work');

// ---------- parser ----------

const kinds = (cmd) => findShips(cmd, CWD).map((h) => h.kind);

test('splits on shell separators and respects quotes', () => {
  assert.deepEqual(splitCommands(`cd a && git push origin main; echo "x && y" | cat`), [
    ['cd', 'a'],
    ['git', 'push', 'origin', 'main'],
    ['echo', 'x && y'],
    ['cat'],
  ]);
});

const SHIPS = [
  ['git push origin main', 'git-push'],
  ['git push', 'git-push'],
  ['git push -u origin HEAD', 'git-push'],
  ['git push --force-with-lease origin main', 'git-push'],
  ['git -C projects/velinx-hub push origin main', 'git-push'],
  ['cd projects/velinx-hub && git push origin feature:main', 'git-push'],
  ['GIT_TRACE=1 git push origin main', 'git-push'],
  ['git -c push.default=current push', 'git-push'],
  ['bash -c "git push origin main"', 'git-push'],
  ['pwsh -Command "git push origin main"', 'git-push'],
  ['gh pr merge 12 --squash', 'gh-merge'],
  ['gh pr merge --auto -R tareqag/velinx-hub', 'gh-merge'],
  ['vercel --prod', 'vercel'],
  ['vercel deploy --prod --yes', 'vercel'],
  ['npx vercel --prod', 'vercel'],
  ['npx --yes vercel@latest deploy --prod', 'vercel'],
  ['pnpm dlx vercel --target production', 'vercel'],
  ['vercel --target=production', 'vercel'],
  ['vercel promote https://x.vercel.app', 'vercel'],
  ['echo hi; vercel --cwd projects/velinx-hub --prod', 'vercel'],
];
for (const [cmd, kind] of SHIPS) {
  test(`catches: ${cmd}`, () => assert.deepEqual(kinds(cmd), [kind]));
}

const SAFE = [
  'git status',
  'git log --oneline main',
  'git pull origin main',
  'git checkout main',
  'gh pr view 12',
  'gh pr create --base main',
  'vercel',
  'vercel deploy',
  'npx vercel --yes',
  'echo vercel --prod is gated', // echo, not vercel
  'npm run build',
];
for (const cmd of SAFE) {
  test(`ignores: ${cmd}`, () => assert.deepEqual(kinds(cmd), []));
}

test('follows cd and git -C into the right folder', () => {
  const [a] = findShips('cd projects/velinx-hub && git push origin main', CWD);
  assert.equal(a.cwd, path.resolve(CWD, 'projects/velinx-hub'));
  const [b] = findShips('git -C projects/x push', CWD);
  assert.equal(b.cwd, path.resolve(CWD, 'projects/x'));
  const [c] = findShips('vercel --cwd=projects/y --prod', CWD);
  assert.equal(c.cwd, path.resolve(CWD, 'projects/y'));
});

test('refspecs: which pushes hit main/master', () => {
  const fakeGit = (branch) => (args) => {
    if (args[0] === 'symbolic-ref') return `${branch}\n`;
    if (args[0] === 'rev-parse' && args.includes('@{u}')) throw new Error('no upstream');
    if (args[0] === 'rev-parse') return 'ok';
    throw new Error(args.join(' '));
  };
  const t = (cmd, branch = 'feature') => protectedTargets(findShips(cmd, CWD)[0], fakeGit(branch)).map((x) => x.ref);
  assert.deepEqual(t('git push origin main'), ['main']);
  assert.deepEqual(t('git push origin +main'), ['main']);
  assert.deepEqual(t('git push origin feature:refs/heads/master'), ['master']);
  assert.deepEqual(t('git push origin feature'), []);
  assert.deepEqual(t('git push origin feature:dev'), []);
  assert.deepEqual(t('git push origin v1.0:refs/tags/v1.0'), []);
  assert.deepEqual(t('git push'), []);
  assert.deepEqual(t('git push', 'main'), ['main']);
  assert.deepEqual(t('git push origin HEAD', 'main'), ['main']);
  assert.deepEqual(t('git push origin HEAD', 'feature'), []);
  assert.deepEqual(t('git push --all origin'), ['main', 'master']);
  const del = protectedTargets(findShips('git push origin --delete main', CWD)[0], fakeGit('x'));
  assert.equal(del[0].deleting, true);
  const del2 = protectedTargets(findShips('git push origin :main', CWD)[0], fakeGit('x'));
  assert.equal(del2[0].deleting, true);
});

test('normalizeRepo matches the hub', () => {
  assert.equal(normalizeRepo('https://github.com/TareqAG/velinx-hub.git'), 'tareqag/velinx-hub');
  assert.equal(normalizeRepo('git@github.com:tareqag/velinx-hub'), 'tareqag/velinx-hub');
  assert.equal(normalizeRepo('tareqag/velinx-hub'), 'tareqag/velinx-hub');
});

test('fallback text check', () => {
  assert.ok(looksLikeShip('git push origin main'));
  assert.ok(looksLikeShip('vercel deploy --prod'));
  assert.ok(!looksLikeShip('git status'));
});

// ---------- end to end ----------

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepos() {
  const root = mkdtempSync(path.join(tmpdir(), 'velinx-gate-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
  sh(work, 'config', 'user.email', 'test@example.com');
  sh(work, 'config', 'user.name', 'Gate Test');
  sh(work, 'checkout', '-q', '-b', 'main');
  writeFileSync(path.join(work, 'a.txt'), '1');
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'one');
  return { root, origin, work };
}

function fakeHub(answers) {
  const seen = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const ok = req.headers.authorization === 'Bearer test-token';
    const q = Object.fromEntries(u.searchParams);
    seen.push(q);
    res.setHeader('content-type', 'application/json');
    if (!ok) {
      res.statusCode = 401;
      return res.end('{"error":"unauthorised"}');
    }
    res.end(JSON.stringify(answers(q)));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

function runGate(command, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'gate.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => {
      const parsed = out ? JSON.parse(out) : null;
      resolve({ code, deny: parsed?.hookSpecificOutput?.permissionDecision === 'deny', reason: parsed?.hookSpecificOutput?.permissionDecisionReason ?? '' });
    });
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
  });
}

test('end to end: blocks, then lets an approved commit through to the ask prompt', async (t) => {
  const { root, origin, work } = makeRepos();
  const approved = new Set();
  const pending = new Set();
  const hub = await fakeHub((q) => ({ status: approved.has(q.hash) ? 'approved' : pending.has(q.hash) ? 'pending' : 'none' }));
  t.after(() => {
    hub.server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { VELINX_HUB_URL: hub.url, VELINX_HUB_TOKEN: 'test-token' };
  const head = sh(work, 'rev-parse', 'HEAD');

  // 1. no approval yet
  let r = await runGate('git push origin main', work, env);
  assert.equal(r.code, 0);
  assert.ok(r.deny, 'should block');
  assert.match(r.reason, /no deploy approval/);
  assert.match(r.reason, new RegExp(head.slice(0, 7)));
  assert.equal(hub.seen.at(-1).repo, normalizeRepo(origin));
  assert.equal(hub.seen.at(-1).hash, head);
  assert.equal(hub.seen.at(-1).stage, 'deploy');

  // 2. submitted, waiting on Tareq
  pending.add(head);
  r = await runGate('git push origin main', work, env);
  assert.ok(r.deny);
  assert.match(r.reason, /waiting on Tareq/);

  // 3. approved: silent (so the ask rule still prompts), never "allow"
  approved.add(head);
  r = await runGate('git push origin main', work, env);
  assert.equal(r.deny, false);
  assert.equal(r.reason, '');

  // 4. also from another folder via cd, and via plain `git push` on main
  r = await runGate(`cd "${work}" && git push`, root, env);
  assert.equal(r.deny, false);

  // 5. a new commit isn't covered by the old approval
  writeFileSync(path.join(work, 'a.txt'), '2');
  sh(work, 'commit', '-qam', 'two');
  r = await runGate('git push origin main', work, env);
  assert.ok(r.deny);

  // 6. pushing a feature branch is never gated (no hub call)
  const calls = hub.seen.length;
  r = await runGate('git push origin HEAD:feature', work, env);
  assert.equal(r.deny, false);
  assert.equal(hub.seen.length, calls);

  // 7. vercel --prod with uncommitted changes is blocked before asking the hub
  writeFileSync(path.join(work, 'b.txt'), 'dirty');
  r = await runGate('vercel --prod', work, env);
  assert.ok(r.deny);
  assert.match(r.reason, /uncommitted/);

  // 8. deleting main is always blocked
  r = await runGate('git push origin --delete main', work, env);
  assert.ok(r.deny);
});

test('end to end: fails closed', async (t) => {
  const { root, work } = makeRepos();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // hub unreachable
  let r = await runGate('git push origin main', work, { VELINX_HUB_URL: 'http://127.0.0.1:9', VELINX_HUB_TOKEN: 'test-token' });
  assert.ok(r.deny);
  assert.match(r.reason, /couldn't reach the hub/);

  // no token
  r = await runGate('git push origin main', work, { VELINX_HUB_URL: 'http://127.0.0.1:9', VELINX_HUB_TOKEN: '' });
  assert.ok(r.deny);
  assert.match(r.reason, /VELINX_HUB_TOKEN/);

  // wrong token: hub says 401
  const hub = await fakeHub(() => ({ status: 'approved' }));
  t.after(() => hub.server.close());
  r = await runGate('git push origin main', work, { VELINX_HUB_URL: hub.url, VELINX_HUB_TOKEN: 'wrong' });
  assert.ok(r.deny);

  // not a git repo
  r = await runGate('vercel --prod', root, { VELINX_HUB_URL: hub.url, VELINX_HUB_TOKEN: 'test-token' });
  assert.ok(r.deny);
});

test('unreadable hook input that mentions shipping is blocked, anything else passes', async () => {
  const raw = (stdin) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(HERE, 'gate.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end(stdin);
    });
  let r = await raw('{"tool_input":{"command":"git push origin main"},"cwd":"C:\bad\V"}');
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).hookSpecificOutput.permissionDecision, 'deny');
  r = await raw('not json, just ls');
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

test('behind a proxy (cloud): gate and doctor reach the hub through HTTP(S)_PROXY', async (t) => {
  const { root, work } = makeRepos();
  const approved = new Set();
  const hub = await fakeHub((q) => ({ status: approved.has(q.hash) ? 'approved' : 'none' }));
  // A tunnelling proxy like the cloud's: CONNECT to any host is sent to the fake hub.
  let tunnels = 0;
  const proxy = createServer();
  proxy.on('connect', (req, client, head) => {
    tunnels++;
    const upstream = netConnect(hub.server.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  t.after(() => {
    proxy.close();
    hub.server.close();
    rmSync(root, { recursive: true, force: true });
  });
  // hub.velinx.invalid can't resolve, so only the proxy can reach it.
  const env = { VELINX_HUB_URL: 'http://hub.velinx.invalid', VELINX_HUB_TOKEN: 'test-token', HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '' };
  const head = sh(work, 'rev-parse', 'HEAD');

  let r = await runGate('git push origin main', work, env);
  assert.ok(r.deny);
  assert.match(r.reason, /no deploy approval/, 'reached the hub through the proxy');

  approved.add(head);
  r = await runGate('git push origin main', work, env);
  assert.equal(r.deny, false, r.reason);

  // Without a proxy the made-up host is unreachable: fails closed.
  r = await runGate('git push origin main', work, { ...env, HTTP_PROXY: '', http_proxy: '' });
  assert.ok(r.deny);
  assert.match(r.reason, /couldn't reach the hub/);

  // The start-up check is silent when it gets through the proxy.
  const doctor = await new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(HERE, 'hub.mjs'), 'doctor'], { env: { ...process.env, ...env } });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.on('close', () => resolve(out));
    c.stdin.end();
  });
  assert.equal(doctor, '');
  assert.ok(tunnels >= 3, `went through the proxy (${tunnels} tunnels)`);
});

test('behind a proxy: if the relaunched gate dies silently, the push is blocked (fails closed)', async (t) => {
  const { root, work } = makeRepos();
  // Preloaded into every Node process; it kills only the relaunched child (the one with proxy support on).
  const crash = path.join(root, 'crash-in-child.cjs');
  writeFileSync(crash, "if (process.env.NODE_USE_ENV_PROXY === '1') process.exit(3);\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = await runGate('git push origin main', work, {
    VELINX_HUB_URL: 'http://hub.velinx.invalid',
    VELINX_HUB_TOKEN: 'test-token',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NODE_USE_ENV_PROXY: '',
    NODE_OPTIONS: `--require "${crash.split(path.sep).join('/')}"`, // NODE_OPTIONS eats backslashes
  });
  assert.equal(r.code, 0);
  assert.ok(r.deny, 'must block');
  assert.match(r.reason, /crashed behind the cloud proxy/);
});
