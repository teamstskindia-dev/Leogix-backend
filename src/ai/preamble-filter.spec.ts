import { PreambleFilter, stripPreamble } from './preamble-filter.js';

/** Streams the text in small pieces, like a model does, and returns what the user would see. */
function stream(text: string, size = 7) {
  const f = new PreambleFilter();
  let out = '';
  for (let i = 0; i < text.length; i += size) out += f.push(text.slice(i, i + size));
  return out + f.flush();
}

describe('PreambleFilter', () => {
  it('drops a note the model wrote to itself before the answer', () => {
    const reply =
      "The user writes in Hinglish, so I'll reply in Hinglish. The user's name in memory is Prem.\n\nHere's your Excel sheet with 5 students' marks:\n\n```xlsx\n# Marks\nName,Maths\nAarav,88\n```";
    expect(stream(reply)).toBe("Here's your Excel sheet with 5 students' marks:\n\n```xlsx\n# Marks\nName,Maths\nAarav,88\n```");
    expect(stripPreamble(reply)).toMatch(/^Here's your Excel sheet/);
  });

  it.each([
    'Prem, yeh rahi aapki Excel sheet:\n\n```xlsx\n# Marks\n```',
    "Here's the answer: 42.",
    'The user interface in React is built from components.\n\nEach component…',
    'Short',
  ])('leaves normal answers untouched: %s', (reply) => {
    expect(stream(reply)).toBe(reply);
    expect(stream(reply, 1)).toBe(reply);
  });

  it('keeps a reply that is nothing but such a note (rather than showing nothing)', () => {
    expect(stripPreamble("I should reply in English.")).toBe("I should reply in English.");
  });

  it('gives up dropping when the "note" turns out to be a long answer', () => {
    const long = 'The user asked about tax. ' + 'Tax is a levy. '.repeat(120);
    expect(stream(long)).toBe(long);
  });
});
