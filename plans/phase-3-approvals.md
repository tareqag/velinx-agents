# Phase 3: approvals that actually block (Gate 1: Idea)

Project: Velinx hub (internal). Repo: tareqag/velinx-hub + tareqag/velinx-agents.
Goal: Tareq approves gates in the hub, and Claude Code can't push to main, merge, or deploy to production without an approval pinned to the exact commit.

## 1. Hub routes (velinx-hub)

Both use the existing `HUB_INGEST_TOKEN` Bearer. Move the token check out of `api/ingest` into `lib/bearer.ts` and reuse it. Add `api/gates` to the middleware matcher exclusion (the route checks the Bearer itself).

**POST /api/gates** (submit a gate)
```json
{ "project": 12 | "tareqag/velinx-hub", "stage": "idea|design|build|deploy",
  "summary": "...", "artifact_ref": "https://...", "artifact_hash": "<sha or plan hash>" }
```
- `project` is a project id, or a repo slug. A repo slug only works if exactly one active project uses that repo; otherwise the call returns 409 and asks for the id.
- Upserts the `stages` row: status `awaiting_approval`, with the new summary, ref and hash. Resubmitting with a new hash resets an approved or changes-requested stage back to waiting. The old approval stays in `approvals`, but it no longer matches.
- If that stage is already approved for this exact hash, the call returns `approved` and changes nothing.
- Sets the director to `waiting`, so the building walks them to Waiting, and writes an `events` row.
- Sends the "gate waiting" email (section 5). If the email fails, the gate is still saved.
- Returns `{ stage_id, status }`.

**GET /api/gates/check?project=&stage=&hash=** (also accepts `repo=` in place of `project=`)
- Looks up the most recent `approvals` row for that stage where `artifact_hash = hash`:
  - `approve`: returns **approved**.
  - `changes` / `reject`: returns **rejected**, plus the comment.
  - No row, but the stage is `awaiting_approval` with this hash: returns **pending**.
  - Anything else (unknown hash or unknown project): returns **none**. The hook treats this the same as pending.
- With `repo=`, it returns approved if any project on that repo has an approval for that exact hash at that stage. That's safe because the approval is pinned to a commit SHA, so two projects sharing the hub repo (Phase 3, Phase 4) don't get in each other's way.

**GET /api/gates/decisions?since=<iso>** (small extra, used for pickup)
- Returns the gate decisions made after `since`: stage, project, decision, comment and hash.

When Tareq decides in the hub, `decideStage` also sets the director back to idle, so they leave Waiting.

## 2. Schema

No new tables or columns. Everything needed is already there: `stages.artifact_hash`, and `approvals.artifact_hash` + `decision` (pinned at decision time, which `decideStage` already does).
I'll add one index: `approvals (stage_id, artifact_hash, decided_at desc)`.

## 3. How hash pinning works

- **Idea / design gates**: the hash is the plan version, `sha256(plan file)` cut to 12 characters. Any edit to the plan changes the hash, so an old approval stops matching.
- **Build / deploy gates**: the hash is the full 40-character commit SHA that will ship.
- The approval row copies `stages.artifact_hash` at the moment Tareq clicks. If I resubmit a new commit while the old one sits approved, the new one is pending. The old approval never carries over.
- **What the hook needs**: a **deploy** approval for the exact SHA being pushed, merged or deployed. A build approval alone doesn't unlock production.

## 4. PreToolUse hook (velinx-agents): `.claude/hooks/gate.mjs`

It's wired as a separate PreToolUse entry with matcher `Bash`, kept apart from `hub.mjs`. That's on purpose: hub.mjs never blocks, but gate.mjs **fails closed**.

**What it catches** (it reads `tool_input.command` and splits on `&&`, `;`, `||` and `|`):
| Command | SHA it checks |
|---|---|
| `git push <remote> main` / `master` / `HEAD:main` / `<ref>:main`, `--all`, `--mirror`, and plain `git push` when the current branch is main/master | `git rev-parse <source ref>` |
| `gh pr merge <n>` | `gh pr view <n> --json headRefOid` (the PR head) |
| `vercel --prod`, `vercel deploy --prod`, `npx vercel ... --prod`, `vercel promote` | `git rev-parse HEAD`, and **blocks if the working tree is dirty** (uncommitted changes would ship unapproved) |

- **Working directory**: it follows a leading `cd <dir> &&`, `git -C <dir>` and `--cwd`, falling back to the hook's `cwd`.
- **Repo**: it takes the `origin` URL and normalises it to `owner/name`.
- It calls `GET /api/gates/check?repo=&stage=deploy&hash=` with a 4-second timeout.

**Decisions:**
- **approved**: the hook prints nothing and exits 0. It must **never** return `allow`, because that would skip the existing `ask` rules. So the "ask" prompt still appears as the second lock.
- **pending / none / rejected / hub unreachable / can't work out the SHA or repo**: the hook returns `permissionDecision: "deny"` with a reason, for example:
  > Blocked: deploy gate for tareqag/velinx-hub @ 3f2a91c is waiting on Tareq. Submit it with POST /api/gates (or it's already in Approvals); approve it in the hub, then retry.

**The director's side:**
- Before shipping, the director submits the deploy gate itself.
- To pick up decisions on its next turn, `hub.mjs prompt` (UserPromptSubmit) will also call `/api/gates/decisions?since=<cursor>` and print any new decisions as added context ("Gate 4 for Velinx hub @ 3f2a91c: approved. Comment: ..."). It keeps the cursor in `.claude/.gate-cursor` (git-ignored).
- Mid-turn, the director can poll `/check` directly.
- `CLAUDE.md` gets a short "Submitting gates" section.

**Known limit:** this is a guardrail for the agent, not a sandbox. A push hidden inside a script (`bash deploy.sh`) wouldn't be parsed. The `ask` rules and the "never deploy without go-ahead" rule in CLAUDE.md still cover that case.
- If you want a server-side lock later: for free on public repos, GitHub branch protection; on Vercel, "Ignored Build Step" calling `/check` (it runs on every build, so it catches anything that reaches main).

## 5. Email when a gate is waiting: cheapest free option

**Recommended: Resend free tier** (3,000 emails a month, 100 a day, $0).
- It's one `fetch` from `POST /api/gates`, with no SDK.
- It needs `RESEND_API_KEY` and `NOTIFY_EMAIL` set as Vercel env vars, which you set yourself.
- It sends from a verified `velinx` domain (a few DNS records). Until that's set up, it can only send from `onboarding@resend.dev` to the account owner's address, which is enough for alerts to just you.
- The email is subject + summary + a link to /approvals. It contains no secrets.

Alternatives:
- **Gmail SMTP with an app password** (free, but adds nodemailer and an app password to look after).
- **ntfy.sh** (free, no account, but it's a phone push notification, not an email).

## 6. How to test

1. **Hook parser unit tests** (`node --test`, no network): about 25 commands mapped to the expected `{ gated, repo, ref }`. They include tricky ones: `git push origin feature:main`, `git push --force-with-lease origin main`, `cd projects/x && git push`, and `git push origin dev` (not gated).
2. **Route tests against a Vercel preview** (previews are free and allowed), pointed at a Neon **branch**, not the prod DB. Use curl to: submit, check (pending), approve in the preview UI, check (approved), check a different hash (none), resubmit a new hash (pending again), and send a bad token (401).
3. **End to end, without touching any real main**:
   - Make a local bare repo as `origin` and register a "Gate test" project pointing at it.
   - Have Claude run `git push origin main`: blocked with the message.
   - Approve it in the hub, and the retry reaches the `ask` prompt.
   - Make a new commit: blocked again.
   - Point `VELINX_HUB_URL` at a dead URL: blocked (fail closed).
4. **Email**: one real gate submit from the preview, then confirm it arrived.

## Order of work / size

- `[M]` routes + bearer + middleware
- `[S]` decideStage resets the director
- `[M]` gate.mjs + tests
- `[S]` decisions pickup in hub.mjs
- `[S]` email
- `[S]` CLAUDE.md + settings.json wiring

All of it runs through build-worker → build-lead, then qa. About one session.

**Bootstrapping:** until Phase 3 is live, the hub can't gate its own first deploy. That one push to main needs your go-ahead in chat (the ask rule), the same as today.
