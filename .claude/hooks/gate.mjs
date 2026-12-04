#!/usr/bin/env node
// PreToolUse gate on Bash/PowerShell: nothing reaches production without Tareq's approval in the hub.
//
// Catches pushes to main/master, `gh pr merge`, and `vercel --prod` / `vercel promote`.
// For each, it works out the repo and the exact commit, then asks the hub:
//   GET /api/gates/check?repo=<owner/name>&stage=deploy&hash=<sha>
// approved -> stays silent, so the normal "ask" permission prompt still runs (second lock).
//             It never answers "allow": that would skip the ask rules.
// anything else, including the hub being unreachable or the commit being unknowable -> deny.
//
// Unlike hub.mjs this FAILS CLOSED. Needs VELINX_HUB_URL and VELINX_HUB_TOKEN (.claude/settings.local.json
// on the laptop, or environment variables in a cloud environment).

import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { findShips, hostPath, looksLikeShip, normalizeRepo, protectedTargets } from './gate-lib.mjs';
import { needsProxyRelaunch, relaunchWithProxy } from './proxy.mjs';

const URL_BASE = (process.env.VELINX_HUB_URL || 'https://velinx-hub.vercel.app').replace(/\/$/, '');
const TOKEN = process.env.VELINX_HUB_TOKEN;

/** Thrown by deny() to stop main(). The answer has already been written. */
class Denied extends Error {}

function deny(reason) {
  // writeSync so the JSON is fully out, then unwind and let Node exit by itself (exit code 0).
  // No process.exit(): on Windows, exiting while a fetch socket is closing can crash Node with
  // a libuv assertion (exit 127), and Claude Code would then ignore the deny.
  writeSync(
    1,
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }),
  );
  throw new Denied(reason);
}

async function readStdin() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function runner(bin, cwd) {
  return (args) => execFileSync(bin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
}

function remoteRepo(git, remote) {
  if (remote && /[:/\\]/.test(remote)) return normalizeRepo(remote); // a URL or path, not a remote name
  const name = remote || 'origin';
  return normalizeRepo(git(['remote', 'get-url', name]).trim());
}

/** Turns one detected command into [{ repo, sha, what }]. Throws with a reason if it can't be pinned. */
function pin(hit) {
  const git = runner('git', hit.cwd);
  const sha = (ref) => git(['rev-parse', '--verify', `${ref}^{commit}`]).trim();

  if (hit.kind === 'git-push') {
    const targets = protectedTargets(hit, git);
    if (!targets.length) return [];
    let remote = hit.remote;
    if (!remote) {
      try {
        const cur = git(['symbolic-ref', '--short', '-q', 'HEAD']).trim();
        remote = git(['config', `branch.${cur}.remote`]).trim();
      } catch {
        remote = 'origin';
      }
    }
    const repo = remoteRepo(git, remote);
    return targets.map((t) => {
      if (t.deleting) throw new Error(`that would delete ${t.ref} on ${repo}. Tareq does that by hand.`);
      return { repo, sha: sha(t.src), what: `push to ${t.ref}` };
    });
  }

  if (hit.kind === 'gh-merge') {
    const repo = hit.repo ? normalizeRepo(hit.repo) : remoteRepo(git, 'origin');
    const args = ['pr', 'view'];
    if (hit.selector) args.push(hit.selector);
    if (hit.repo) args.push('--repo', hit.repo);
    args.push('--json', 'headRefOid', '-q', '.headRefOid');
    const head = runner('gh', hit.cwd)(args).trim();
    if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error(`couldn't read the PR's head commit from gh`);
    return [{ repo, sha: head.toLowerCase(), what: `merge PR ${hit.selector ?? '(current branch)'}` }];
  }

  if (hit.kind === 'vercel') {
    if (hit.promote) throw new Error(`\`vercel promote\` can't be pinned to a commit. Tareq runs promotes by hand.`);
    const repo = remoteRepo(git, 'origin');
    const dirty = git(['status', '--porcelain']).trim();
    if (dirty) throw new Error(`the working tree in ${hit.cwd} has uncommitted changes, and they would ship unapproved. Commit first, then get the deploy gate approved for that commit.`);
    return [{ repo, sha: sha('HEAD'), what: 'production deploy' }];
  }
  return [];
}

async function check(repo, sha) {
  const q = new URLSearchParams({ repo, stage: 'deploy', hash: sha });
  const res = await fetch(`${URL_BASE}/api/gates/check?${q}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`the hub answered ${res.status}`);
  return res.json();
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw || '{}');
  } catch {
    // Can't read the hook input. Fail closed if it smells like shipping; otherwise there's nothing to gate.
    if (looksLikeShip(raw)) deny('Blocked: the gate hook could not read this command, and it looks like it ships to production.');
    return;
  }
  const command = String(input?.tool_input?.command ?? '');
  if (!command) return;
  const cwd = input.cwd ? hostPath(input.cwd) : process.cwd();

  let hits;
  try {
    hits = findShips(command, cwd);
  } catch {
    if (looksLikeShip(command)) deny('Blocked: this looks like it ships to production, but the gate hook could not parse it. Split it into a plain command.');
    return;
  }
  if (!hits.length) return;

  let pins = [];
  try {
    for (const h of hits) pins.push(...pin(h));
  } catch (e) {
    deny(`Blocked: ${e.message}`);
  }
  if (!pins.length) return; // e.g. a push to a feature branch

  if (!TOKEN) deny('Blocked: VELINX_HUB_TOKEN is not set, so the deploy gate cannot be checked. Set it in .claude/settings.local.json on the laptop, or as an environment variable in the cloud environment.');

  // Behind a proxy (cloud sessions), re-run with Node's proxy support on; the child makes the decision.
  if (needsProxyRelaunch()) {
    const child = relaunchWithProxy(raw);
    if (child.stdout) {
      writeSync(1, child.stdout); // the child's deny
      return;
    }
    if (child.status === 0) return; // approved: stay silent so the ask rules still prompt
    deny('Blocked: the gate check failed behind the proxy. Fails closed.');
  }

  for (const p of pins) {
    const short = p.sha.slice(0, 7);
    let r;
    try {
      r = await check(p.repo, p.sha);
    } catch (e) {
      deny(`Blocked: couldn't reach the hub to check the deploy gate for ${p.repo} @ ${short} (${e.message}). Fails closed.`);
    }
    if (r.status === 'approved') continue;
    const how = `node .claude/hooks/hub.mjs gate --project ${p.repo} --stage deploy --hash ${p.sha} --summary "..."`;
    if (r.status === 'pending') {
      deny(`Blocked: the deploy gate for ${p.repo} @ ${short} (${p.what}) is waiting on Tareq in Approvals. Retry once it is approved in the hub.`);
    }
    if (r.status === 'rejected') {
      deny(`Blocked: Tareq didn't approve the deploy gate for ${p.repo} @ ${short}${r.comment ? `. Comment: "${r.comment}"` : ''}. Make the changes, then resubmit.`);
    }
    deny(`Blocked: no deploy approval for ${p.repo} @ ${short} (${p.what}). Submit it for Tareq with: ${how}. The gate then waits on Tareq.`);
  }
  // All approved: say nothing, so the "ask" rules still prompt.
}

main()
  .catch((e) => {
    if (e instanceof Denied) return;
    try {
      deny(`Blocked: the gate hook failed (${e?.message ?? e}). Fails closed.`);
    } catch {
      /* Denied: written */
    }
  })
  .finally(() => {
    process.exitCode = 0;
  });
