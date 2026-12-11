import { CLIENT_HISTORY_WINDOW, FULL_REPLIES, lastSettledTurn, OLDER_REPLY_CHARS, shortenReply, trimHistory } from './history-window.js';

const long = (label: string, chars = 3000) => `${label}: ` + 'This sentence explains one more detail of the answer. '.repeat(Math.ceil(chars / 55));
/** A chat of `exchanges` question/answer pairs, then the latest question. */
const chat = (exchanges: number, reply = (i: number) => long(`answer ${i}`)) => [
  ...Array.from({ length: exchanges }, (_, i) => [
    { role: 'user', content: `question ${i}` },
    { role: 'assistant', content: reply(i) },
  ]).flat(),
  { role: 'user', content: 'latest question' },
];

describe('trimHistory', () => {
  it('sends the latest message and the 10 before it (was 20)', () => {
    const out = trimHistory(chat(15));
    expect(CLIENT_HISTORY_WINDOW).toBe(10);
    expect(out).toHaveLength(11);
    expect(out[0]).toEqual({ role: 'user', content: 'question 10' });
    expect(out.at(-1)).toEqual({ role: 'user', content: 'latest question' });
  });

  it("keeps Leo's last two replies whole and shortens his older long ones", () => {
    const out = trimHistory(chat(5));
    const replies = out.filter((t) => t.role === 'assistant');
    expect(FULL_REPLIES).toBe(2);
    expect(replies.slice(-2).map((r) => r.content)).toEqual([long('answer 3'), long('answer 4')]);
    for (const r of replies.slice(0, -2)) {
      expect(r.content.length).toBeLessThanOrEqual(OLDER_REPLY_CHARS + 2);
      expect(r.content.endsWith('\n…')).toBe(true);
    }
    // What the reply was about stays
    expect(replies[0].content.startsWith('answer 0: This sentence')).toBe(true);
  });

  it('keeps user messages and short replies as they are', () => {
    const turns = chat(5, (i) => `short answer ${i}`);
    turns[0] = { role: 'user', content: long('pasted code') };
    expect(trimHistory(turns)).toEqual(turns);
  });

  it('leaves a single message alone', () => {
    const one = [{ role: 'user', content: 'hi' }];
    expect(trimHistory(one)).toBe(one);
  });

  it('shortens the same reply the same way every time, so the start of the chat repeats exactly', () => {
    expect(trimHistory(chat(4))[1]).toEqual(trimHistory(chat(5))[1]);
  });
});

describe('shortenReply', () => {
  it('cuts at a paragraph end when there is one late enough', () => {
    const text = 'A'.repeat(900) + '\n\n' + 'B'.repeat(900);
    expect(shortenReply(text)).toBe('A'.repeat(900) + '\n…');
  });

  it('otherwise cuts at a sentence end', () => {
    const out = shortenReply(long('answer'));
    expect(out.endsWith('answer.\n…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(OLDER_REPLY_CHARS + 2);
  });

  it('closes a code block that the cut leaves open', () => {
    const text = 'Here is the code:\n\n```js\n' + 'const x = 1;\n'.repeat(200) + '```\nDone.';
    const out = shortenReply(text);
    expect(out.match(/```/g)).toHaveLength(2);
    expect(out.endsWith('```\n…')).toBe(true);
  });

  it('returns short text unchanged', () => {
    expect(shortenReply('short')).toBe('short');
  });
});

describe('lastSettledTurn', () => {
  it("is Leo's newest reply that is already in its final form (the third from the end)", () => {
    const turns = trimHistory(chat(4));
    const i = lastSettledTurn(turns.slice(0, -1));
    expect(turns[i]).toEqual(expect.objectContaining({ role: 'assistant' }));
    expect(turns[i].content.endsWith('\n…')).toBe(true);
    expect(turns.slice(i + 1).filter((t) => t.role === 'assistant')).toHaveLength(FULL_REPLIES);
  });

  it('is -1 while every reply is still sent whole', () => {
    expect(lastSettledTurn(chat(2))).toBe(-1);
  });
});
