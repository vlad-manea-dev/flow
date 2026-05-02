# FlowState

X-ray vision into your teammates' local git work, before they push.

## Layout

- `extension/` — VSCode extension (TypeScript). Background diff agent + sidebar.
- `backend/` — Vercel serverless API. Stores diffs in Vercel KV, calls Claude.

## Backend (Vercel)

```sh
cd backend
npm install
cp .env.example .env.local   # fill in ANTHROPIC_API_KEY + KV creds
npx vercel link              # link to a Vercel project
npx vercel env pull .env.local
npx vercel dev               # local dev on http://localhost:3000
```

To deploy: `npx vercel deploy --prod`.

Provision a Vercel KV store from the Vercel dashboard and link it to the project — env vars (`KV_REST_API_URL`, `KV_REST_API_TOKEN`, etc.) are auto-injected.

## Extension

```sh
cd extension
npm install
npm run compile
```

Open the `extension/` folder in VSCode and press `F5` to launch an Extension Development Host. On first run it asks for your name + a session code (leave blank to create one).

Point at a deployed backend by setting `FLOWSTATE_BACKEND_URL` in the env that launches VSCode (defaults to `http://localhost:3000`).

## Endpoints

- `POST /api/diff` — `{ user_id, session_id, name, diff, timestamp }`
- `GET  /api/session/:id` — list of `{ user_id, name, last_seen }`
- `POST /api/ask` — `{ session_id, asking_user_id, target_user_id, question, include_own_diff }`
