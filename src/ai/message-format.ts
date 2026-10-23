import type { ChatMessageParam, ContentPart } from '../llm/openrouter.client.js';

const isEmpty = (content: ChatMessageParam['content']) =>
  typeof content === 'string' ? !content.trim() : content.length === 0;

const toParts = (content: ChatMessageParam['content']): ContentPart[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content;

/** Two turns from the same side become one (text joined; images and files kept). */
function merge(a: ChatMessageParam['content'], b: ChatMessageParam['content']): ChatMessageParam['content'] {
  if (typeof a === 'string' && typeof b === 'string') return `${a}\n\n${b}`;
  return [...toParts(a), ...toParts(b)];
}

/**
 * The exact shape every provider handles well:
 *  - exactly one system message, at the top (all instructions and context joined in order)
 *  - then turns that strictly alternate user → assistant → user, starting with the user
 * Empty turns are dropped and back-to-back turns from the same side are merged (e.g. a question
 * whose answer failed or was stopped, followed by the user asking again).
 */
export function toProviderMessages(messages: ChatMessageParam[]): ChatMessageParam[] {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : toParts(m.content).map((p) => (p.type === 'text' ? p.text : '')).join('\n')).trim())
    .filter(Boolean)
    .join('\n\n');

  const turns: ChatMessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'system' || isEmpty(m.content)) continue;
    const last = turns.at(-1);
    if (!last && m.role === 'assistant') continue; // the conversation must open with the user
    if (last?.role === m.role) {
      turns[turns.length - 1] = { role: m.role, content: merge(last.content, m.content) };
    } else {
      turns.push({ role: m.role, content: m.content });
    }
  }

  return system ? [{ role: 'system', content: system }, ...turns] : turns;
}
