import { SLIDES_PROMPT } from './models.js';
import { currentDeckNote, DeckPhotos, latestDeck, readyPhotos, wantsSlides, withoutPhotos } from './slides.js';

const DECK = '```pptx\ntheme: corporate\n# India and AI\nlayout: cover\nphoto: An office at dusk\n# Next\n- One: two\n```';
const afterDeck = [
  { role: 'user', content: 'AI pe ek ppt bana do' },
  { role: 'assistant', content: `Ye rahi aapki PPT.\n\n${DECK}` },
];

describe('wantsSlides', () => {
  it.each([
    'ek it sector downfall vs ai pe ek ppt ready krke do 4 pages ki with source',
    'make a 5 slide presentation on AI',
    'ppt on climate change',
    'convert this pdf into a power point',
    'is pdf ka ppt bana do',
    'AI ke upar 6 slides chahiye images ke sath',
    'ek presentation banao with images and charts',
    'pitch deck for my chai startup',
    'एआई पर पीपीटी बनाओ',
    // 21 Dec 2026: went to the router as a picture for a presentation
    'suno mujhe mere college  project presentation ke liye 3 page ki ppt chahiye image mt use krna bs acha content and layout and design dene .. , college project is biodegradable  waste se plastic bana .., now give me ppt',
    'project presentation ke liye ppt chahiye, images mat dalna',
    'ppt bana do, no images for the slides',
    'make a presentation without images for my class',
    'presentation ke liye 5 slides bana do with photos',
  ])('a request for a presentation: %s', (text) => {
    expect(wantsSlides(text)).toBe(true);
  });

  it.each([
    'ppt kaise banate hain',
    'what is a ppt',
    'how to add animation in powerpoint',
    'powerpoint shortcuts batao',
    'explain this ppt',
    'is ppt ka summary bana do',
    'convert the ppt to pdf',
    'make a background image for my presentation',
    'ppt ke liye ek logo bana do',
    'can you make ppt? yes or no',
    'ek billi ki photo banao',
    'dark theme karo',
    'monthly budget ki excel sheet bana do',
  ])('not a request for a presentation: %s', (text) => {
    expect(wantsSlides(text)).toBe(false);
  });

  it.each([
    'dark theme karo',
    'slide 3 badlo',
    'acha thoda layout and design acha use kro background mein slides mein',
    'cover ki photo change karo',
    'cover mein achi photo chahiye',
    'isko hindi mein karo',
    'thoda professional banao',
    'pink karo',
    'ek chart add kar do',
    'last wala hata do',
    'make it shorter',
    'can you use a dark theme?',
  ])('a change to the deck Leo just made: %s', (text) => {
    expect(wantsSlides(text, afterDeck)).toBe(true);
  });

  it.each(['thanks', 'ab isko word mein do', 'ek billi ki photo banao', 'iska ek video banao', 'what is GST?', 'kaunsa share kharidu'])(
    'something else after the deck: %s',
    (text) => {
      expect(wantsSlides(text, afterDeck)).toBe(false);
    },
  );

  it('later in the chat, a change needs to name the presentation', () => {
    const later = [...afterDeck, { role: 'user', content: 'what is GST?' }, { role: 'assistant', content: 'A tax.' }];
    expect(wantsSlides('ppt ka theme dark karo', later)).toBe(true);
    expect(wantsSlides('slide 2 change karo', later)).toBe(true);
    expect(wantsSlides('isko short karo', later)).toBe(false);
    expect(wantsSlides('ppt ka theme dark karo', [])).toBe(false);
  });
});

describe('latestDeck', () => {
  it('finds the newest deck and says whether all of it is there', () => {
    const newer = { role: 'assistant', content: DECK.replace('corporate', 'dark') };
    expect(latestDeck([...afterDeck, newer])).toMatchObject({ whole: true, deck: expect.stringContaining('theme: dark') });
    expect(latestDeck([{ role: 'user', content: 'hi' }])).toBeUndefined();
    // Cut by the page (no closing fence), or shortened by trimHistory (fence closed, then "…")
    expect(latestDeck([{ role: 'assistant', content: DECK.slice(0, 60) }])?.whole).toBe(false);
    expect(latestDeck([{ role: 'assistant', content: `${DECK}\n…` }])?.whole).toBe(false);
  });

  it('gives a follow-up the whole deck in a note', () => {
    expect(currentDeckNote('theme: dark\n# A')).toContain('```pptx\ntheme: dark\n# A\n```');
  });
});

describe('DeckPhotos', () => {
  const ID = /\[ready:([0-9a-f-]{36})\]/;
  const run = (text: string, opts: { known?: string[]; max?: number; make?: (id: string, d: string) => Promise<boolean>; step?: number } = {}) => {
    const make = vi.fn(opts.make ?? (async () => true));
    const photos = new DeckPhotos(new Set(opts.known), opts.max ?? 3, make);
    const step = opts.step ?? 1;
    const parts: string[] = [];
    for (let i = 0; i < text.length; i += step) parts.push(photos.push(text.slice(i, i + step)));
    parts.push(photos.flush());
    return { photos, make, out: parts.join(''), parts };
  };

  it.each([1, 7, 1000])('starts a photo for each photo line and puts its id on the line (chunks of %i)', async (step) => {
    const { photos, make, out } = run(`Ye rahi PPT.\n${DECK}\nAur kuch?`, { step });
    const id = ID.exec(out)![1];
    expect(make).toHaveBeenCalledExactlyOnceWith(id, 'An office at dusk');
    // Nothing else changes
    expect(out.replace(` [ready:${id}]`, '')).toBe(`Ye rahi PPT.\n${DECK}\nAur kuch?`);
    expect(photos.text).toBe(out);
    expect(await photos.settle()).toEqual({ made: [id], failed: [] });
  });

  it('only holds back lines that may be photo lines', () => {
    const { parts } = run('```pptx\n# Abc\nphoto: x\n', { step: 1 });
    expect(parts.slice(0, 13).join('')).toBe('```pptx\n# Abc');
    expect(parts.slice(14, 22).join('')).toBe('');
  });

  it('keeps photos already made, but not an id that is not from this chat', () => {
    const mine = '11111111-1111-4111-8111-111111111111';
    const line = (id: string) => `\`\`\`pptx\nphoto: A desk [ready:${id}]\n\`\`\``;
    const kept = run(line(mine), { known: [mine] });
    expect(kept.make).not.toHaveBeenCalled();
    expect(kept.out).toBe(line(mine));
    const other = run(line('22222222-2222-4222-8222-222222222222'), { known: [mine] });
    expect(other.make).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'A desk');
    expect(other.out).not.toContain('22222222');
  });

  it('stops at the limit, and leaves photo words outside a deck alone', () => {
    const many = '```pptx\nphoto: a\nphoto: b\nphoto: c\n```';
    expect(run(many, { max: 2 }).make).toHaveBeenCalledTimes(2);
    const none = run(many, { max: 0 });
    expect(none.make).not.toHaveBeenCalled();
    expect(none.out).toBe(many);
    expect(run('photo: a cat\n```python\nphoto: x\n```').make).not.toHaveBeenCalled();
  });

  it('reports the photos that failed, whose marks then come off the text', async () => {
    const { photos, out } = run(DECK, { make: async () => { throw new Error('down'); } });
    const { made, failed } = await photos.settle();
    expect(made).toEqual([]);
    expect(withoutPhotos(out, failed)).toBe(DECK);
    expect([...readyPhotos([out])]).toEqual(failed);
  });
});

describe('SLIDES_PROMPT', () => {
  it("names every theme and layout the page can draw (frontend src/utils/slides.ts)", () => {
    for (const name of ['corporate', 'dark', 'colourful', 'nature', 'elegant']) expect(SLIDES_PROMPT).toContain(`${name}:`);
    for (const name of ['cover', 'points', 'two-column', 'chart', 'table', 'timeline', 'big-number', 'photo']) expect(SLIDES_PROMPT).toContain(`- ${name}:`);
  });
});
