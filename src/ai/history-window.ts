// How much of a chat's earlier messages reaches the model with each new message. The whole window is
// sent again every time, so in long chats history was most of the input: ~16k tokens per message from
// the 7th turn on, with Leo's replies averaging ~1,100 tokens each (Dec 2026).

/**
 * Earlier messages sent with each new one; older ones reach the model only through the chat's running
 * summary (ConversationMemoryService folds them in). The web client may send more: prepareChat trims.
 * Was 20.
 */
export const CLIENT_HISTORY_WINDOW = 10;
/** Leo's latest replies stay whole: follow-ups ("iska code do", "make it shorter") are about them. */
export const FULL_REPLIES = 2;
/** Older replies in the window keep their opening, which says what they were about. */
export const OLDER_REPLY_CHARS = 1200;

/** Marks the end of a shortened reply. */
const SHORTENED = '\n…';

interface Turn {
  role: string;
  content: string;
}

/**
 * The turns the model gets: the latest message, the CLIENT_HISTORY_WINDOW messages before it, Leo's
 * last FULL_REPLIES replies whole and his older ones shortened. User messages are kept as they are.
 */
export function trimHistory<T extends Turn>(turns: T[]): T[] {
  if (turns.length <= 1) return turns;
  const earlier = turns.slice(0, -1).slice(-CLIENT_HISTORY_WINDOW);
  let fullLeft = FULL_REPLIES;
  const kept = earlier
    .reverse()
    .map((t) => {
      if (t.role !== 'assistant') return t;
      if (fullLeft > 0) {
        fullLeft--;
        return t;
      }
      return t.content.length > OLDER_REPLY_CHARS ? { ...t, content: shortenReply(t.content) } : t;
    })
    .reverse();
  return [...kept, turns[turns.length - 1]];
}

/** The opening of a long reply, cut at a paragraph or sentence end, with any open code block closed. */
export function shortenReply(text: string, max = OLDER_REPLY_CHARS): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const paragraph = cut.lastIndexOf('\n\n');
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('? '), cut.lastIndexOf('! '), cut.lastIndexOf('। '));
  if (paragraph > max * 0.6) cut = cut.slice(0, paragraph);
  else if (sentence > max * 0.6) cut = cut.slice(0, sentence + 1);
  cut = cut.trimEnd();
  // A code block cut open would make the turns after it read as code
  if ((cut.match(/```/g) ?? []).length % 2 === 1) cut += '\n```';
  return cut + SHORTENED;
}

/**
 * The last of these turns that the next request sends again unchanged: the newest of Leo's replies
 * already in its final form (shortened, or short enough to stay whole). Up to and including it, the
 * next request starts the same way, so that is where a prompt-cache breakpoint pays off. -1 if none.
 */
export function lastSettledTurn(turns: { role: string }[]): number {
  let replies = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'assistant' && ++replies === FULL_REPLIES + 1) return i;
  }
  return -1;
}
