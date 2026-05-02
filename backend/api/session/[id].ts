import type { VercelRequest, VercelResponse } from '@vercel/node';
import { listMembers } from '../_kv';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const id = req.query.id;
  if (typeof id !== 'string') return res.status(400).json({ error: 'bad id' });
  const members = await listMembers(id);
  return res.status(200).json(members);
}
