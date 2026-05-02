import type { VercelRequest, VercelResponse } from '@vercel/node';
import { putDiff, upsertMember } from './_kv';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  const { user_id, session_id, name, diff, timestamp } = req.body ?? {};
  if (!user_id || !session_id || typeof diff !== 'string') {
    return res.status(400).json({ error: 'missing fields' });
  }
  const ts = typeof timestamp === 'number' ? timestamp : Date.now();
  await putDiff(session_id, user_id, { diff, timestamp: ts, name: name ?? 'unknown' });
  await upsertMember(session_id, { user_id, name: name ?? 'unknown', last_seen: ts });
  return res.status(200).json({ ok: true });
}
