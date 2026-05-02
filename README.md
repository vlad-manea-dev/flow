# TeamFlow MVP (Phase 1)

This repository contains the first implementation phase for TeamFlow:

- VS Code extension skeleton
- Start Session / Join Session commands
- Convex schema with session/member mutations and queries
- Privacy-safe heartbeat sender and status bar indicator

## What is implemented

### VS Code extension

- `TeamFlow: Start Session`
- `TeamFlow: Join Session`
- `TeamFlow: Leave Session`
- `TeamFlow: Set My Task`
- `TeamFlow: Mark Blocked`
- `TeamFlow: Mark Unblocked`
- `TeamFlow: Pause Sharing`
- `TeamFlow: Resume Sharing`
- `TeamFlow: Copy Join Code`
- `TeamFlow: Show Team Panel`
- `TeamFlow: Ask Coordinator`
- Left status bar indicator for connection state (icon flips to pause when sharing is paused)
- Heartbeat loop every `teamflow.heartbeatIntervalSeconds` (default 45s)
- Team panel with members and `progressState`
- One-click `Ask Coordinator` button inside Team panel
- First non-LLM intervention heuristic:
  - blocked member detection
  - stale heartbeat detection
  - high diagnostics warning
- Approve/deny flow for pending heuristic interventions
- Phase 4 baseline coordinator summary endpoint (LLM with heuristic fallback)
- Phase 5 policy controls:
  - confidence-gated intervention sync
  - manual-only policy tagging for high-risk interventions
  - anti-repeat cooldown for recently resolved interventions
  - notification cooldown to reduce nudge spam
- Phase 6 coordinator quality:
  - trend window analysis from recent heartbeats
  - diagnostics delta awareness in coordinator recommendations
  - repeated-uncertain state detection for clearer action guidance
- Phase 7 UX polish:
  - pending approvals queue with counts
  - intervention history (latest resolved)
  - filters for member progress and intervention type
- UX/coordination refinements:
  - Team panel auto-opens on start/join and auto-refreshes while open
  - Coordinator question input in-panel (e.g. "what is Jeff doing right now?")
  - duplicate/overlap task detection intervention
  - task note now combines manual input with auto-inferred context from file/branch
- Phase 8 panel rewrite (theme-aware, in-panel control):
  - VS Code theme-styled team panel (cards, pills, badges using editor theme variables)
  - Header with copyable join code, refresh, pause/resume sharing, leave session
  - Team health bar with 0–100 score and `healthy / warning / critical` label
  - "Your status" card: live state pill, current task, quick actions
    (`Set task`, `I'm blocked`, `I'm unblocked`)
  - Member cards with colored progress pills, last-heartbeat time-ago, stale flag
  - Intervention cards with severity pills, confidence bar, action policy badge,
    and inline `Approve` / `Deny`
  - Coordinator section with source badge, recommendations, and a 5-entry Q&A history
  - Panel state persistence (filters and question input survive auto-refresh)
  - Auto-refresh pauses while user is typing
- Bug fixes:
  - Task note, manual state override, and pause flag are now reset on session
    start, join, and leave, so old context never bleeds into a new session
- Phase 9 project tracking + direct messages + tighter coordinator:
  - **Project Status card** under the health bar. Each extension uploads
    `CLAUDE.md` / `PRD.md` / `README.md` from the workspace, plus per-member
    recent file saves and recent task notes. A Claude-powered project agent
    estimates `current phase`, `% complete`, `next milestone`, `risks`, and
    cites `evidence` from the team's actual activity.
  - **Direct messages**: per-member `Message` button, an inline composer
    (recipient + body + Send) inside the panel, an inbox list, and a
    `TeamFlow: Send Message to Teammate` command. New unread messages pop a
    VS Code notification with `Reply` and `Open panel` actions.
  - **Coordinator quality**: now consumes project docs, recent edits, and
    distinct task history. Hard prompt rules force it to (a) call the snapshot
    tool first, (b) only answer team/project questions and politely refuse
    off-topic input, (c) cite real names/files/tasks instead of generic
    filler. Heuristic fallback also detects off-topic questions and asks
    for a coordination question instead.
  - Convex env: `ANTHROPIC_API_KEY` and `TEAMFLOW_AGENT_MODEL` must be set on
    the Convex deployment via `npx convex env set ...`, not just `.env.local`,
    or coordinator/project-status will fall back to heuristics.

Heartbeats only send metadata (no code content, no screenshots):

- active file name
- git branch
- workspace name
- diagnostics count
- task note
- progress state

### Convex backend

- `sessions`, `members`, `heartbeats` tables
- `interventions`, `decisions` tables
- Mutations:
  - `startSession`
  - `joinSession`
  - `upsertHeartbeat`
  - `syncHeuristicInterventions`
  - `decideIntervention`
- Query:
  - `getSessionStatus`
- HTTP actions:
  - `POST /api/teamflow/start-session`
  - `POST /api/teamflow/join-session`
  - `POST /api/teamflow/heartbeat`
  - `POST /api/teamflow/session-status`
  - `POST /api/teamflow/interventions/sync`
  - `POST /api/teamflow/interventions/decide`
  - `POST /api/teamflow/coordinator-summary`

### LLM coordinator (Phase 4)

`/api/teamflow/coordinator-summary` calls a TeamFlow coordinator agent that is built with Vercel's agent stack (`ai` + tool loop) and returns:

- `insight`
- `teamHealth`
- `recommendations`
- `source` (`llm` or `heuristic`)

Set `TEAMFLOW_AGENT_MODEL` in your Convex function environment to enable LLM mode.  
Set `ANTHROPIC_API_KEY` to enable Claude calls.

Defaults:

- model: `claude-3-5-sonnet-latest` (override with `TEAMFLOW_AGENT_MODEL`)

If `ANTHROPIC_API_KEY` is missing, the endpoint automatically falls back to deterministic heuristic summary.

For hackathon track alignment, a Chat SDK integration example is included at:

- `chat-sdk/teamflow-bot.example.ts`

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Start Convex in one terminal:

   ```bash
   npm run convex:dev
   ```

3. In VS Code settings, set:

   - `teamflow.backendUrl` to your Convex site URL (`https://<deployment>.convex.site`)
   - optional `teamflow.heartbeatIntervalSeconds`
   - optional `teamflow.minInterventionConfidence` (default `0.75`)
   - optional `teamflow.notificationCooldownSeconds` (default `120`)

4. Build extension:

   ```bash
   npm run build
   ```

5. Launch extension host from VS Code (`Run Extension`) and use TeamFlow commands.

## Validation commands

```bash
npm run typecheck
npm run lint
```
