# velinx-agents

The Claude Code setup that runs Velinx work. Opus directs, Sonnet leads review, and Haiku workers each do one task. The building at https://velinx-hub.vercel.app shows the team live.

## Setup (once per laptop)

1. Clone this repo and open it in Claude Code:
   ```bash
   git clone https://github.com/tareqag/velinx-agents.git
   cd velinx-agents
   claude
   ```
2. Copy `.claude/settings.local.example.json` to `.claude/settings.local.json`, then paste in your hub token. That file is git-ignored.
3. Check the building updates. This should make every agent go back to bed:
   ```bash
   VELINX_HUB_TOKEN=<token> node .claude/hooks/hub.mjs reset
   ```

Needs Node 18 or newer.

## How it works

| File | What it does |
|---|---|
| `CLAUDE.md` | The director's rules: team, review loop, retries, approval gates, scope |
| `.claude/agents/*-worker.md` | Haiku workers, one per department, each doing one task at a time |
| `.claude/agents/*-lead.md` | Sonnet leads that review a worker's result and pass or fail it |
| `.claude/hooks/hub.mjs` | Sends updates to the hub when you prompt, delegate, wait or finish |
| `.claude/settings.json` | Wires up the hooks and the permission rules: asks before push or deploy, blocks force-push and reading `.env` |

Client projects are cloned into `projects/<client>-<project>/`. They're git-ignored here because each one has its own repo.

## What moves in the building

| Claude Code | Building |
|---|---|
| You send a prompt | Director goes to their desk |
| Director hands a task to `build-worker` | A Build worker walks to their desk, and their head shows the task size |
| Worker hands it back | Worker walks to In review |
| `build-lead` finishes reviewing | Lead and the reviewed workers go back to Quarters |
| Claude Code needs your input | Director waits |
| A task fails after 2 retries | Worker goes to Blocked |
| Turn ends | Director goes back to Quarters |
