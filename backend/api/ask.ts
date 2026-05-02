import type { VercelRequest, VercelResponse } from '@vercel/node';
import Anthropic from '@anthropic-ai/sdk';
import { getDiff, listMembers } from './_kv';

const MODEL = 'claude-sonnet-4-6';

const client = new Anthropic();

function buildPrompt(opts: {
  asking_name: string;
  target_name: string;
  target_diff: string;
  own_diff: string | null;
  question: string;
}): string {
  if (opts.own_diff !== null) {
    return `You are a code assistant helping detect potential merge conflicts between two developers' local changes.

Developer A (${opts.asking_name}) has these local changes:
${opts.own_diff || '(no uncommitted changes)'}

Developer B (${opts.target_name}) has these local changes:
${opts.target_diff || '(no uncommitted changes)'}

Answer the user's question: ${opts.question}

Specifically:
- Are they editing the same files? Which ones?
- Are they editing overlapping lines or functions?
- Will these likely conflict on merge? How bad?
- What should they do about it?

Be specific. Name the files and functions at risk.`;
  }

  return `You are a code assistant helping a developer understand what their teammate is currently working on.

The teammate's name is ${opts.target_name}.
Here is their current local git diff (uncommitted changes):

${opts.target_diff || '(no uncommitted changes)'}

The user asked: ${opts.question}

Answer specifically — mention file names, function names, and the nature of the changes. Do not be generic. Keep it to 2-5 sentences unless the question demands more detail.`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const { session_id, asking_user_id, target_user_id, question, include_own_diff } = req.body ?? {};
  if (!session_id || !asking_user_id || !target_user_id || !question) {
    return res.status(400).json({ error: 'missing fields' });
  }

  try {
    const [targetRec, ownRec, members] = await Promise.all([
      getDiff(session_id, target_user_id),
      include_own_diff ? getDiff(session_id, asking_user_id) : Promise.resolve(null),
      listMembers(session_id),
    ]);

    if (!targetRec) {
      return res.status(404).json({ error: 'no diff for target user yet' });
    }

    const target_name =
      members.find(m => m.user_id === target_user_id)?.name ?? targetRec.name ?? 'teammate';
    const asking_name = members.find(m => m.user_id === asking_user_id)?.name ?? 'you';

    const prompt = buildPrompt({
      asking_name,
      target_name,
      target_diff: targetRec.diff,
      own_diff: include_own_diff ? ownRec?.diff ?? '' : null,
      question,
    });

    const result = await client.messages.create({
      model: MODEL,
      max_tokens: 1024,
      system: [
        {
          type: 'text',
          text: 'You are FlowState, a concise code assistant. Always cite file names and function names when discussing diffs.',
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [{ role: 'user', content: prompt }],
    });

    const answer = result.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim();

    return res.status(200).json({ answer });
  } catch (e: any) {
    return res.status(500).json({ error: e?.message ?? String(e) });
  }
}
