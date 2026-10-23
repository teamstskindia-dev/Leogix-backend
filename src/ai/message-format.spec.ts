import { toProviderMessages } from './message-format.js';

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
