import type { ChatMessageParam, ContentPart } from '../llm/openrouter.client.js';
import { lastSettledTurn } from './history-window.js';

const isEmpty = (content: ChatMessageParam['content']) =>
  typeof content === 'string' ? !content.trim() : content.length === 0;

const toParts = (content: ChatMessageParam['content']): ContentPart[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content;

const textOf = (content: ChatMessageParam['content']) =>
  typeof content === 'string' ? content : toParts(content).map((p) => (p.type === 'text' ? p.text : '')).join('\n');

const endsWithBreakpoint = (content: ChatMessageParam['content']) =>
  typeof content !== 'string' && content.findLast((p) => p.type === 'text')?.cache_control !== undefined;

/** Two turns from the same side become one (text joined; images and files kept). */
function merge(a: ChatMessageParam['content'], b: ChatMessageParam['content']): ChatMessageParam['content'] {
  if (typeof a === 'string' && typeof b === 'string') return `${a}\n\n${b}`;
  return [...toParts(a), ...toParts(b)];
}

/**
 * The message with a prompt-cache breakpoint at the end of its text: the model's server keeps
 * everything up to here for a few minutes, and the next request that starts the same way is
 * charged ~10% for that part. Only Anthropic models get it; the client removes it for the rest.
 */
export function withCacheBreakpoint(message: ChatMessageParam): ChatMessageParam {
  const parts = toParts(message.content);
  const last = parts.findLastIndex((p) => p.type === 'text');
  if (last === -1) return message;
  return { ...message, content: parts.map((p, i) => (i === last ? { ...p, cache_control: { type: 'ephemeral' as const } } : p)) };
}

/**
 * The exact shape every provider handles well:
 *  - exactly one system message, at the top (all instructions and context joined in order)
 *  - then turns that strictly alternate user → assistant → user, starting with the user
 * Empty turns are dropped and back-to-back turns from the same side are merged (e.g. a question
 * whose answer failed or was stopped, followed by the user asking again).
 * A system message that ends in a cache breakpoint keeps it: the system message is then text
 * parts, each ending where a breakpoint was.
 */
export function toProviderMessages(messages: ChatMessageParam[]): ChatMessageParam[] {
  const systemParts: { text: string; cached: boolean }[] = [];
  let pending: string[] = [];
  for (const m of messages) {
    if (m.role !== 'system') continue;
    const text = textOf(m.content).trim();
    if (text) pending.push(text);
    if (endsWithBreakpoint(m.content) && pending.length) {
      systemParts.push({ text: pending.join('\n\n'), cached: true });
      pending = [];
    }
  }
  if (pending.length) systemParts.push({ text: pending.join('\n\n'), cached: false });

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

  if (!systemParts.length) return turns;
  const system: ChatMessageParam = systemParts.some((p) => p.cached)
    ? {
        role: 'system',
        content: systemParts.map((p) => (p.cached ? { type: 'text', text: p.text, cache_control: { type: 'ephemeral' } } : { type: 'text', text: p.text })),
      }
    : { role: 'system', content: systemParts.map((p) => p.text).join('\n\n') };
  return [system, ...turns];
}

/**
 * Notes for this message only (today's date, search instructions, a verified Sudoku answer), put
 * with the user's latest message instead of the instructions at the top: the top then stays the
 * same from one message to the next, so it and the earlier turns can be cached. The note comes
 * first, so the user's own words are the last thing the model reads.
 */
export function withNotes(message: ChatMessageParam, notes: string[]): ChatMessageParam {
  const text = notes.map((n) => n.trim()).filter(Boolean).join('\n\n');
  if (!text) return message;
  const note = `<ask_leo_note>\n${text}\n</ask_leo_note>`;
  if (typeof message.content === 'string') {
    return { ...message, content: message.content.trim() ? `${note}\n\n${message.content}` : note };
  }
  return { ...message, content: [{ type: 'text', text: note }, ...message.content] };
}

/**
 * Everything the model gets for one message, in an order that keeps what repeats between messages
 * at the start, where it can be cached:
 *  1. the shared system prompt (the same in every chat): cache breakpoint
 *  2. this message's extra rules, memory and project: cache breakpoint (the same while the chat
 *     stays on the same kind of task)
 *  3. the chat summary (changes every few messages)
 *  4. the turns, with a breakpoint after the last one the next request sends again unchanged
 *     (only when nothing was cut from the start of the chat: once the window slides, the start
 *     changes every message and writing it to the cache would cost more than it saves)
 *  5. notes for this message only, with the latest user message
 */
export function assembleChatMessages(p: {
  prompt: { core: string; extras?: string };
  context: ChatMessageParam[];
  summary?: ChatMessageParam;
  turns: ChatMessageParam[];
  notes: string[];
  /** Keep the notes in the instructions instead (web plugin searches: the latest message is the query). */
  notesInInstructions?: boolean;
  /** Mark the settled turns for caching. */
  cacheTurns?: boolean;
}): ChatMessageParam[] {
  const lasting: ChatMessageParam[] = [...(p.prompt.extras ? [{ role: 'system' as const, content: p.prompt.extras }] : []), ...p.context];
  // Without a user message to go with (never in practice), the notes stay in the instructions
  const notesUp = p.notesInInstructions || p.turns.at(-1)?.role !== 'user';
  const notes = notesUp ? p.notes.map((content) => ({ role: 'system' as const, content })) : [];
  const messages = toProviderMessages([
    withCacheBreakpoint({ role: 'system', content: p.prompt.core }),
    ...lasting.map((m, i) => (i === lasting.length - 1 ? withCacheBreakpoint(m) : m)),
    ...(p.summary ? [p.summary] : []),
    ...notes,
    ...p.turns,
  ]);

  const last = messages.length - 1;
  if (!notesUp && messages[last]?.role === 'user') messages[last] = withNotes(messages[last], p.notes);
  if (p.cacheTurns) {
    const settled = lastSettledTurn(messages.slice(0, last));
    if (settled > 0) messages[settled] = withCacheBreakpoint(messages[settled]);
  }
  return messages;
}
