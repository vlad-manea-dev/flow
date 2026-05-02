# FlowState — CLAUDE.md

## What We're Building

FlowState is a VSCode extension that gives developers x-ray vision into their teammates' local work — before it's pushed. It runs a silent background agent that periodically captures `git diff` and pushes it to a shared backend. Any teammate can then ask the agent what someone else is working on, get a plain-English summary, and detect merge conflicts before they happen.

One sentence: **A VSCode extension that lets hackathon teammates silently share their local git state and ask an AI agent what each other is doing and whether their work will conflict.**

---

## Architecture

```
Each user's VSCode (extension, background agent)
            ↓
Every 2 mins: git diff HEAD → POST { user_id, session_id, diff } to backend
            ↓
Vercel backend stores latest diff per user in KV
            ↓
User asks: "what is Alex working on?" or "will this conflict with mine?"
            ↓
Extension fetches Alex's diff (+ optionally your own diff) from KV
            ↓
Claude summarises / detects conflicts → renders in sidebar
            ↓
User can ask follow-up questions in a chat thread
```

---

## Tech Stack

| Layer | Tool |
|---|---|
| Editor extension | VSCode extension (TypeScript) |
| Local agent | Background diff daemon inside extension |
| Backend | Vercel serverless functions |
| Team state storage | Vercel KV |
| AI reasoning | Claude (claude-sonnet-4-6, runs on user's machine via backend) |
| Sidebar UI | VSCode Webview (HTML/CSS/JS) |

---

## Data Pipeline

### Step 1 — Capture (extension background agent, every 2 mins)

```typescript
const diff = execSync('git diff HEAD').toString()
await fetch(`${BACKEND_URL}/api/diff`, {
  method: 'POST',
  body: JSON.stringify({
    user_id,
    session_id,
    diff,
    timestamp: Date.now()
  })
})
```

Only POST if diff has changed since last push — avoid redundant writes.

### Step 2 — Store (POST /api/diff)

Store latest diff in Vercel KV:
```
key: diff:{session_id}:{user_id}
value: { diff, timestamp }
```

Also update member presence:
```
key: session:{session_id}:members
value: [{ user_id, name, last_seen }]
```

### Step 3 — Ask (user-triggered)

User asks a question in the sidebar — e.g. "what is Alex working on?" or "will Alex's changes conflict with mine?"

Extension POSTs to `/api/ask`:
- Fetches Alex's latest diff from KV
- If conflict check: also fetches the asking user's diff
- Calls Claude with the diff(s) + question
- Returns plain-English summary

### Step 4 — Follow-up

The sidebar maintains a chat thread per session. User can ask follow-up questions. Each follow-up sends the same diff context + conversation history to Claude.

---

## API Endpoints

### POST /api/diff
**Body:** `{ user_id, session_id, diff, timestamp }`
**Action:** Store latest diff for this user in KV, update member presence
**Returns:** `{ ok: true }`

### GET /api/session/:session_id
**Action:** Return all members in session with last_seen timestamp
**Returns:** `[{ user_id, name, last_seen }]`

### POST /api/ask
**Body:** `{ session_id, asking_user_id, target_user_id, question, include_own_diff: boolean }`
**Action:** Fetch target's diff (and optionally asker's diff) from KV, call Claude
**Returns:** `{ answer: string }`

---

## VSCode Extension Structure

```
src/
  extension.ts       ← activation, registers commands, starts agent + sidebar
  agent.ts           ← background daemon: git diff → POST /api/diff every 2 mins
  session.ts         ← loads/saves session config (user_id, session_id, name)
  sidebar/
    SidebarProvider.ts  ← VSCode WebviewViewProvider
    panel.html          ← sidebar UI (teammate list + chat interface)
```

---

## Sidebar UI

### Sections
1. **Session info** — session code, your name, active members with last-seen indicator
2. **Teammate list** — each member shown with a dot (green = active in last 5 mins, grey = idle)
3. **Ask FlowState** — text input. Examples:
   - "What is Alex working on?"
   - "Will my changes conflict with Maria's?"
   - "Who is touching auth.ts?"
4. **Chat thread** — renders Claude's responses inline, supports follow-up questions

---

## Onboarding Flow

On first activation (or no saved config):
1. VSCode input box: enter your name
2. VSCode input box: enter session code (or generate a new one)
3. Config saved to workspace `.vscode/flowstate.json` (gitignored)
4. Agent starts immediately

---

## Claude Prompts

### Prompt 1 — Diff summary (single teammate)

```
You are a code assistant helping a developer understand what their teammate is currently working on.

The teammate's name is {name}.
Here is their current local git diff (uncommitted changes):

{diff}

Summarise what they are working on in 2-4 sentences. Be specific — mention file names, function names, and the nature of the changes. Do not be generic.
```

### Prompt 2 — Conflict detection (two diffs)

```
You are a code assistant helping detect potential merge conflicts between two developers' local changes.

Developer A ({asking_user}) has these local changes:
{diff_a}

Developer B ({target_user}) has these local changes:
{diff_b}

Answer the user's question: {question}

Specifically:
- Are they editing the same files? Which ones?
- Are they editing overlapping lines or functions?
- Will these likely conflict on merge? How bad?
- What should they do about it?

Be specific. Name the files and functions at risk.
```

### Prompt 3 — Follow-up question

```
You are a code assistant. The user is asking a follow-up question about their teammate's code changes.

Context already provided:
{prior_summary}

Teammate's full diff:
{diff}

Follow-up question: {question}

Answer specifically and concisely.
```

---

## What We Are NOT Building

- No screenshots or screen recording
- No audio or voice
- No authentication — session code is enough for a hackathon
- No persistent history beyond current session
- No mobile
- No push notifications — user pulls information on demand

---

## Build Order

1. Scaffold VSCode extension (`yo code`, TypeScript)
2. Implement session onboarding (name + session code input)
3. Build `agent.ts` — background git diff daemon, POST to `/api/diff`
4. Build `/api/diff` endpoint + Vercel KV storage
5. Build `/api/session/:id` endpoint — member list
6. Build `/api/ask` endpoint — Claude diff summary + conflict detection
7. Build sidebar `SidebarProvider.ts` + `panel.html`
8. Wire sidebar ask input → `/api/ask` → render response
9. Add follow-up chat thread to sidebar
10. Deploy backend to Vercel
11. Test with full team on same session code

---

## Demo Plan

1. Show all four teammates with the extension installed and session joined
2. Open sidebar — show live teammate list with active dots
3. Ask "what is Alex working on?" — show Claude's plain-English summary
4. Ask "will Alex's changes conflict with mine?" — show conflict analysis naming specific files
5. Ask a follow-up: "which function is the riskiest?" — show Claude drilling in
6. Show that Alex's dot goes grey when he stops editing

Do not show code. Show the product working live.
