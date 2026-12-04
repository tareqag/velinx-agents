#!/usr/bin/env node
// Tells the Velinx hub what Claude Code is doing so the building moves.
//
// As a hook (Claude Code pipes the event JSON on stdin):
//   node .claude/hooks/hub.mjs prompt | delegate_start | delegate_end | waiting | stop
// By hand or from the director:
//   node .claude/hooks/hub.mjs blocked build-worker "Xero keys missing"
//   node .claude/hooks/hub.mjs reset
//
// Needs VELINX_HUB_URL and VELINX_HUB_TOKEN: .claude/settings.local.json on the laptop, or environment
// variables in a Claude Code cloud environment. `hub.mjs doctor` (SessionStart) checks both.
// As a hook it never blocks or breaks Claude Code and always exits 0. The only thing it prints is new
// gate decisions on `prompt`, which Claude Code adds to the director's context.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { needsProxyRelaunch, relaunchWithProxy } from './proxy.mjs';

const URL_BASE = (process.env.VELINX_HUB_URL || 'https://velinx-hub.vercel.app').replace(/\/$/, '');
const TOKEN = process.env.VELINX_HUB_TOKEN;
const [, , event, ...args] = process.argv;

async function readStdin() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}

/** Same key on the way out as on the way in, even if Claude Code doesn't send a tool_use_id. */
function taskKey(input) {
  if (input.tool_use_id) return input.tool_use_id;
  const t = input.tool_input || {};
  return createHash('sha1').update(`${input.session_id}|${t.subagent_type}|${t.description}|${t.prompt?.slice(0, 200)}`).digest('hex');
}

function build(event, input) {
  const t = input.tool_input || {};
  switch (event) {
    case 'prompt':
      return { event, session: input.session_id, task: (input.prompt || '').slice(0, 300) };
    case 'delegate_start':
      return { event, session: input.session_id, subagent: t.subagent_type, key: taskKey(input), task: t.description || t.prompt?.slice(0, 160) };
    case 'delegate_end':
      return { event, session: input.session_id, subagent: t.subagent_type, key: taskKey(input) };
    case 'waiting':
      return { event, session: input.session_id, task: input.message };
    case 'stop':
      return { event, session: input.session_id };
    case 'blocked':
      return { event, subagent: args[0], reason: args.slice(1).join(' ') };
    case 'reset':
      return { event };
    default:
      return null;
  }
}

const CURSOR = join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), '.claude', '.gate-cursor');

/**
 * Gate decisions Tareq made in the hub since last time. Printed by the UserPromptSubmit hook,
 * so they land in the director's context at the start of its next turn.
 */
async function pickUpDecisions() {
  let since = '';
  try {
    since = readFileSync(CURSOR, 'utf8').trim();
  } catch {
    /* first run: the hub defaults to the last 24 hours */
  }
  const res = await fetch(`${URL_BASE}/api/gates/decisions?since=${encodeURIComponent(since)}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return;
  const { decisions, cursor } = await res.json();
  if (cursor) writeFileSync(CURSOR, cursor);
  if (!decisions?.length) return;
  const word = { approve: 'APPROVED', changes: 'CHANGES REQUESTED', reject: 'REJECTED' };
  const lines = decisions.map((d) => {
    const who = d.client ? `${d.client} · ${d.project}` : d.project;
    const c = d.comment ? ` Comment: "${d.comment}"` : '';
    return `- ${who} (project ${d.project_id}), ${d.stage} gate @ ${d.artifact_hash}: ${word[d.decision] ?? d.decision}.${c}`;
  });
  process.stdout.write(`Gate decisions from Tareq in the hub since your last turn:\n${lines.join('\n')}\n`);
}

function flags(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const m = /^--([a-z_]+)(?:=(.*))?$/.exec(list[i]);
    if (m) out[m[1]] = m[2] ?? list[++i];
  }
  return out;
}

/** Manual commands for the director. Unlike the hook events, these print results and exit 1 on failure. */
async function manual() {
  if (event === 'hash') {
    const file = args[0];
    if (!file) throw new Error('usage: hub.mjs hash <plan file>');
    console.log(createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12));
    return;
  }
  if (!TOKEN) throw new Error(`VELINX_HUB_TOKEN is not set. ${WHERE_TOKEN}`);
  const f = flags(args);
  if (event === 'gate') {
    // hub.mjs gate --project <id|owner/repo> --stage <idea|design|build|deploy> --hash <h> [--ref <url>] --summary "<text>"
    const res = await fetch(`${URL_BASE}/api/gates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ project: f.project, stage: f.stage, artifact_hash: f.hash, artifact_ref: f.ref, summary: f.summary }),
      signal: AbortSignal.timeout(8000),
    });
    const out = await res.json().catch(() => ({}));
    console.log(JSON.stringify(out));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (event === 'check') {
    // hub.mjs check --project <id> | --repo <owner/repo> --stage <kind> --hash <h>
    const q = new URLSearchParams({ stage: f.stage ?? '', hash: f.hash ?? '' });
    if (f.project) q.set('project', f.project);
    if (f.repo) q.set('repo', f.repo);
    const res = await fetch(`${URL_BASE}/api/gates/check?${q}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(8000),
    });
    const out = await res.json().catch(() => ({}));
    console.log(JSON.stringify(out));
    if (!res.ok) process.exitCode = 1;
  }
}

async function main() {
  if (!TOKEN || !event) return;
  const input = ['blocked', 'reset'].includes(event) ? {} : await readStdin();
  const body = build(event, input);
  if (!body) return;
  const post = fetch(`${URL_BASE}/api/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2500),
  });
  // Both in parallel so the hook stays inside its 5s timeout.
  await Promise.allSettled([post, event === 'prompt' ? pickUpDecisions() : null]);
}

const WHERE_TOKEN =
  'On the laptop, put it in .claude/settings.local.json. In a Claude Code cloud environment, add it as an environment variable in the environment settings.';

/**
 * SessionStart check: is the hub token set and does the hub answer? Prints only when something is
 * wrong (Claude Code adds it to the session's context), so the director can tell Tareq straight away
 * instead of every push being blocked later. Never fails the session.
 */
async function doctor() {
  if (!TOKEN) {
    console.log(`Velinx hub: VELINX_HUB_TOKEN is not set, so the building won't update and every push to main or production deploy will be blocked. ${WHERE_TOKEN} Tell Tareq.`);
    return;
  }
  try {
    const res = await fetch(`${URL_BASE}/api/gates/check?project=0&stage=deploy&hash=000000`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401) console.log('Velinx hub: the hub rejected VELINX_HUB_TOKEN (401). It does not match HUB_INGEST_TOKEN in Vercel. Tell Tareq.');
    else if (!res.ok) console.log(`Velinx hub: ${URL_BASE} answered ${res.status}. Gates may not work. Tell Tareq.`);
  } catch (e) {
    console.log(`Velinx hub: can't reach ${URL_BASE} (${e.message}). In a cloud environment, allow that domain in the environment's network settings. Until then pushes to main are blocked. Tell Tareq.`);
  }
}

async function readRaw() {
  if (process.stdin.isTTY) return '';
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

// No process.exit() here: on Windows, exiting while a fetch socket is still closing can crash
// Node with a libuv assertion. Let the event loop drain and exit on its own.
if (TOKEN && event && event !== 'hash' && needsProxyRelaunch()) {
  // Behind a proxy (cloud sessions): re-run once with Node's proxy support on.
  readRaw()
    .then((raw) => {
      const child = relaunchWithProxy(raw);
      if (child.stdout) process.stdout.write(child.stdout);
      process.exitCode = ['gate', 'check'].includes(event) ? (child.status ?? 1) : 0;
    })
    .catch(() => {
      process.exitCode = ['gate', 'check'].includes(event) ? 1 : 0;
    });
} else if (event === 'doctor') {
  doctor()
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
} else if (['gate', 'check', 'hash'].includes(event)) {
  manual().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
} else {
  main()
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
