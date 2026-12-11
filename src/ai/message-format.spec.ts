import { assembleChatMessages, toProviderMessages, withCacheBreakpoint, withNotes } from './message-format.js';
import { takesCacheBreakpoints, withoutCacheBreakpoints, type ChatMessageParam } from '../llm/openrouter.client.js';

describe('toProviderMessages', () => {
  it('joins every system message into one, at the top, in order', () => {
    const out = toProviderMessages([
      { role: 'system', content: 'You are Leo.' },
      { role: 'system', content: 'Today is Friday.' },
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'Use the web results.' },
    ]);
    expect(out).toEqual([
      { role: 'system', content: 'You are Leo.\n\nToday is Friday.\n\nUse the web results.' },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('starts with the user, drops empty turns and merges back-to-back turns', () => {
    const out = toProviderMessages([
      { role: 'assistant', content: 'Hello! How can I help?' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: '   ' },
      { role: 'user', content: 'q1 again' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ]);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(out[0].content).toBe('q1\n\nq1 again');
  });

  it('keeps images when merging a text turn with a turn that carries a file', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,x' } };
    const out = toProviderMessages([
      { role: 'user', content: 'look at this' },
      { role: 'user', content: [{ type: 'text', text: 'what is it?' }, image] },
    ]);
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'text', text: 'what is it?' }, image] },
    ]);
  });

  it('never produces two turns from the same side in a row', () => {
    const roles = ['user', 'user', 'assistant', 'assistant', 'assistant', 'user', 'assistant', 'user', 'user'] as const;
    const out = toProviderMessages(roles.map((role, i) => ({ role, content: `m${i}` })));
    for (let i = 1; i < out.length; i++) expect(out[i].role).not.toBe(out[i - 1].role);
    expect(out[0].role).toBe('user');
  });
});

const CACHE = { type: 'ephemeral' };

describe('prompt-cache breakpoints', () => {
  it('a system message that ends in a breakpoint keeps it: the system message becomes parts', () => {
    const out = toProviderMessages([
      withCacheBreakpoint({ role: 'system', content: 'You are Leo.' }),
      { role: 'system', content: 'Memory: likes chess.' },
      withCacheBreakpoint({ role: 'system', content: 'Project: answer in Hindi.' }),
      { role: 'system', content: 'Summary: talked about openings.' },
      { role: 'user', content: 'hi' },
    ]);
    expect(out[0]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: 'You are Leo.', cache_control: CACHE },
        { type: 'text', text: 'Memory: likes chess.\n\nProject: answer in Hindi.', cache_control: CACHE },
        { type: 'text', text: 'Summary: talked about openings.' },
      ],
    });
  });

  it('goes on the last text part, after images and files', () => {
    const marked = withCacheBreakpoint({
      role: 'user',
      content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:x' } }],
    });
    expect(marked.content).toEqual([
      { type: 'text', text: 'look', cache_control: CACHE },
      { type: 'image_url', image_url: { url: 'data:x' } },
    ]);
  });

  it('only Anthropic models get them; everyone else gets the same plain text as before', () => {
    const messages: ChatMessageParam[] = [
      { role: 'system', content: [{ type: 'text', text: 'You are Leo.', cache_control: CACHE }, { type: 'text', text: 'Summary.' }] },
      withCacheBreakpoint({ role: 'assistant', content: 'old reply' }),
      { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:x' } }] },
    ] as ChatMessageParam[];
    expect(takesCacheBreakpoints('anthropic/claude-haiku-5.5')).toBe(true);
    expect(takesCacheBreakpoints('openai/gpt-oss-120b')).toBe(false);
    expect(takesCacheBreakpoints('openrouter/auto')).toBe(false);
    expect(withoutCacheBreakpoints(messages)).toEqual([
      { role: 'system', content: 'You are Leo.\n\nSummary.' },
      { role: 'assistant', content: 'old reply' },
      messages[2],
    ]);
  });
});

describe('withNotes', () => {
  it("puts this message's notes before the user's own words", () => {
    expect(withNotes({ role: 'user', content: 'aaj kya date hai?' }, ['Current date: Friday.', 'Search if needed.'])).toEqual({
      role: 'user',
      content: '<ask_leo_note>\nCurrent date: Friday.\n\nSearch if needed.\n</ask_leo_note>\n\naaj kya date hai?',
    });
  });

  it('adds a text part in front of images and files', () => {
    const out = withNotes({ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }, ['Sudoku check']);
    expect(out.content).toEqual([
      { type: 'text', text: '<ask_leo_note>\nSudoku check\n</ask_leo_note>' },
      { type: 'image_url', image_url: { url: 'data:x' } },
    ]);
  });
});

describe('assembleChatMessages', () => {
  const reply = (i: number) => ({ role: 'assistant' as const, content: `reply ${i}` });
  const ask = (i: number) => ({ role: 'user' as const, content: `question ${i}` });
  const base = {
    prompt: { core: 'CORE', extras: 'CODING' },
    context: [{ role: 'system' as const, content: 'MEMORY' }],
    summary: { role: 'system' as const, content: 'SUMMARY' },
    turns: [ask(0), reply(0), ask(1), reply(1), ask(2), reply(2), ask(3)],
    notes: ['DATE', 'SEARCH GUIDE'],
  };
  const parts = (m: ChatMessageParam) => m.content as { text: string; cache_control?: unknown }[];

  it('shared prompt, then lasting context, then the summary; notes go with the latest message', () => {
    const out = assembleChatMessages(base);
    expect(parts(out[0])).toEqual([
      { type: 'text', text: 'CORE', cache_control: CACHE },
      { type: 'text', text: 'CODING\n\nMEMORY', cache_control: CACHE },
      { type: 'text', text: 'SUMMARY' },
    ]);
    expect(out.at(-1)).toEqual({ role: 'user', content: '<ask_leo_note>\nDATE\n\nSEARCH GUIDE\n</ask_leo_note>\n\nquestion 3' });
    // No breakpoint in the turns unless asked
    expect(out.slice(1).every((m) => typeof m.content === 'string')).toBe(true);
  });

  it("marks the end of the turns the next request sends again unchanged: Leo's third-newest reply", () => {
    const out = assembleChatMessages({ ...base, cacheTurns: true });
    const marked = out.flatMap((m, i) => (typeof m.content !== 'string' && m.content.some((p: any) => p.cache_control) ? [i] : []));
    expect(marked).toEqual([0, 2]);
    expect(out[2]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'reply 0', cache_control: CACHE }] });
  });

  it('with no extras or context, the shared prompt is the only cached part', () => {
    const out = assembleChatMessages({ ...base, prompt: { core: 'CORE' }, context: [], summary: undefined });
    expect(out[0].content).toEqual([{ type: 'text', text: 'CORE', cache_control: CACHE }]);
  });

  it('a forced web search keeps the notes in the instructions, so the latest message is only the question', () => {
    const out = assembleChatMessages({ ...base, notesInInstructions: true });
    expect(parts(out[0]).at(-1)).toEqual({ type: 'text', text: 'SUMMARY\n\nDATE\n\nSEARCH GUIDE' });
    expect(out.at(-1)).toEqual(ask(3));
  });
});
