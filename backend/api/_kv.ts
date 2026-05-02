import { kv } from '@vercel/kv';

export interface DiffRecord {
  diff: string;
  timestamp: number;
  name: string;
}

export interface Member {
  user_id: string;
  name: string;
  last_seen: number;
}

export const diffKey = (session_id: string, user_id: string) => `diff:${session_id}:${user_id}`;
export const membersKey = (session_id: string) => `session:${session_id}:members`;

export async function putDiff(session_id: string, user_id: string, rec: DiffRecord) {
  await kv.set(diffKey(session_id, user_id), rec);
}

export async function getDiff(session_id: string, user_id: string): Promise<DiffRecord | null> {
  return (await kv.get<DiffRecord>(diffKey(session_id, user_id))) ?? null;
}

export async function upsertMember(session_id: string, member: Member) {
  const list = ((await kv.get<Member[]>(membersKey(session_id))) ?? []).filter(
    m => m.user_id !== member.user_id
  );
  list.push(member);
  await kv.set(membersKey(session_id), list);
}

export async function listMembers(session_id: string): Promise<Member[]> {
  return (await kv.get<Member[]>(membersKey(session_id))) ?? [];
}
