import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
dotenv.config();
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import Anthropic from '@anthropic-ai/sdk';

const PORT = Number(process.env.PORT ?? 3000);
const MODEL = 'claude-sonnet-4-6';
const STORE_PATH = join(__dirname, 'local-kv.json');

interface DiffRecord { diff: string; timestamp: number; name: string }
interface Member { user_id: string; name: string; last_seen: number }
interface Store {
  diffs: Record<string, DiffRecord>;          // key: `${session}:${user}`
  members: Record<string, Member[]>;          // key: session
}

function load(): Store {
  if (!existsSync(STORE_PATH)) return { diffs: {}, members: {} };
  try { return JSON.parse(readFileSync(STORE_PATH, 'utf8')); }
  catch { return { diffs: {}, members: {} }; }
}
function save(s: Store) { writeFileSync(STORE_PATH, JSON.stringify(s, null, 2)); }

let store = load();
seedDemo();

function seedDemo() {
  const sid = 'demo';
  if (store.members[sid]?.some(m => m.user_id === 'demo-alex')) return;

  const alexDiff = `diff --git a/src/auth.ts b/src/auth.ts
index a1b2c3d..e4f5g6h 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -12,7 +12,18 @@ export async function login(email: string, password: string) {
   const user = await db.users.findOne({ email });
-  if (!user) return null;
-  const ok = await bcrypt.compare(password, user.passwordHash);
-  return ok ? user : null;
+  if (!user) {
+    await audit('login.fail', { email, reason: 'no-user' });
+    return null;
+  }
+  const ok = await bcrypt.compare(password, user.passwordHash);
+  if (!ok) {
+    await audit('login.fail', { email, reason: 'bad-password' });
+    return null;
+  }
+  if (user.mfaEnabled) {
+    return { user, requiresMfa: true };
+  }
+  await audit('login.ok', { userId: user.id });
+  return { user };
 }
+
+async function audit(event: string, meta: object) {
+  await db.auditLog.insert({ event, meta, ts: Date.now() });
+}`;

  const mariaDiff = `diff --git a/src/auth.ts b/src/auth.ts
index a1b2c3d..f9e8d7c 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,6 +10,7 @@ const RATE_LIMIT = 5;
 export async function login(email: string, password: string) {
+  if (await rateLimited(email)) throw new Error('too many attempts');
   const user = await db.users.findOne({ email });
   if (!user) return null;
diff --git a/src/rate-limit.ts b/src/rate-limit.ts
new file mode 100644
--- /dev/null
+++ b/src/rate-limit.ts
@@ -0,0 +1,12 @@
+const attempts = new Map<string, number[]>();
+export async function rateLimited(key: string): Promise<boolean> {
+  const now = Date.now();
+  const window = 60_000;
+  const recent = (attempts.get(key) ?? []).filter(t => now - t < window);
+  recent.push(now);
+  attempts.set(key, recent);
+  return recent.length > 5;
+}`;

  const now = Date.now();
  store.diffs[`${sid}:demo-alex`] = { diff: alexDiff, timestamp: now, name: 'Alex' };
  store.diffs[`${sid}:demo-maria`] = { diff: mariaDiff, timestamp: now, name: 'Maria' };
  store.members[sid] = [
    { user_id: 'demo-alex', name: 'Alex', last_seen: now },
    { user_id: 'demo-maria', name: 'Maria', last_seen: now },
  ];
  save(store);
  console.log('[seed] demo session populated with Alex + Maria');
}

// Keep seeded users perpetually "active" so the green dot stays on during demos.
setInterval(() => {
  const sid = 'demo';
  const list = store.members[sid];
  if (!list) return;
  const now = Date.now();
  for (const m of list) if (m.user_id.startsWith('demo-')) m.last_seen = now;
  save(store);
}, 60_000);

const anthropic = new Anthropic();

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return {}; }
}

function buildPrompt(o: {
  asking_name: string; target_name: string;
  target_diff: string; own_diff: string | null; question: string;
}) {
  if (o.own_diff !== null) {
    return `You are a code assistant helping detect potential merge conflicts between two developers' local changes.

Developer A (${o.asking_name}) has these local changes:
${o.own_diff || '(no uncommitted changes)'}

Developer B (${o.target_name}) has these local changes:
${o.target_diff || '(no uncommitted changes)'}

Answer the user's question: ${o.question}

Specifically:
- Are they editing the same files? Which ones?
- Are they editing overlapping lines or functions?
- Will these likely conflict on merge? How bad?
- What should they do about it?

Be specific. Name the files and functions at risk.`;
  }
  return `You are a code assistant helping a developer understand what their teammate is currently working on.

The teammate's name is ${o.target_name}.
Here is their current local git diff (uncommitted changes):

${o.target_diff || '(no uncommitted changes)'}

The user asked: ${o.question}

Answer specifically — mention file names, function names, and the nature of the changes. Do not be generic. Keep it to 2-5 sentences unless the question demands more detail.`;
}

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  try {
    if (req.method === 'POST' && url.pathname === '/api/diff') {
      const { user_id, session_id, name, diff, timestamp } = await readBody(req);
      if (!user_id || !session_id || typeof diff !== 'string')
        return send(res, 400, { error: 'missing fields' });
      const ts = typeof timestamp === 'number' ? timestamp : Date.now();
      store.diffs[`${session_id}:${user_id}`] = { diff, timestamp: ts, name: name ?? 'unknown' };
      const list = (store.members[session_id] ??= []).filter(m => m.user_id !== user_id);
      list.push({ user_id, name: name ?? 'unknown', last_seen: ts });
      store.members[session_id] = list;
      save(store);
      return send(res, 200, { ok: true });
    }

    const sessionMatch = url.pathname.match(/^\/api\/session\/(.+)$/);
    if (req.method === 'GET' && sessionMatch) {
      return send(res, 200, store.members[sessionMatch[1]] ?? []);
    }

    if (req.method === 'POST' && url.pathname === '/api/ask') {
      const { session_id, asking_user_id, target_user_id, question, include_own_diff } = await readBody(req);
      if (!session_id || !asking_user_id || !target_user_id || !question)
        return send(res, 400, { error: 'missing fields' });

      const target = store.diffs[`${session_id}:${target_user_id}`];
      if (!target) return send(res, 404, { error: 'no diff for target user yet' });
      const own = include_own_diff ? store.diffs[`${session_id}:${asking_user_id}`] ?? null : null;
      const members = store.members[session_id] ?? [];
      const target_name = members.find(m => m.user_id === target_user_id)?.name ?? target.name;
      const asking_name = members.find(m => m.user_id === asking_user_id)?.name ?? 'you';

      const prompt = buildPrompt({
        asking_name, target_name,
        target_diff: target.diff,
        own_diff: include_own_diff ? own?.diff ?? '' : null,
        question,
      });

      const result = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 1024,
        system: [{
          type: 'text',
          text: 'You are FlowState, a concise code assistant. Always cite file names and function names when discussing diffs.',
          cache_control: { type: 'ephemeral' },
        }],
        messages: [{ role: 'user', content: prompt }],
      });

      const answer = result.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map(b => b.text).join('\n').trim();
      return send(res, 200, { answer });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e: any) {
    console.error(e);
    return send(res, 500, { error: e?.message ?? String(e) });
  }
});

server.listen(PORT, () => {
  console.log(`flowstate local backend on http://localhost:${PORT}`);
  console.log(`demo session ready: use session code "demo" to see Alex + Maria`);
});
