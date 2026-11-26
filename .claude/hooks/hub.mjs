#!/usr/bin/env node
// Tells the Velinx hub what Claude Code is doing so the building moves.
//
// As a hook (Claude Code pipes the event JSON on stdin):
//   node .claude/hooks/hub.mjs prompt | delegate_start | delegate_end | waiting | stop
// By hand or from the director:
//   node .claude/hooks/hub.mjs blocked build-worker "Xero keys missing"
//   node .claude/hooks/hub.mjs reset
//
// Needs VELINX_HUB_URL and VELINX_HUB_TOKEN (set in .claude/settings.local.json).
// Never blocks or breaks Claude Code: prints nothing, always exits 0.

import { createHash } from 'node:crypto';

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

async function main() {
  if (!TOKEN || !event) return;
  const input = ['blocked', 'reset'].includes(event) ? {} : await readStdin();
  const body = build(event, input);
  if (!body) return;
  await fetch(`${URL_BASE}/api/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2500),
  });
}

main().catch(() => {}).finally(() => process.exit(0));
