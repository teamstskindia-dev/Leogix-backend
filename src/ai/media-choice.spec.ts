import { askedMediaChoice, makesSomething, mediaChoice, mediaChoiceQuestion } from './media-choice.js';

describe('a scene with no picture or video named: Leo asks which', () => {
  it.each(["create a cat on car's hood...", 'create  a man standing on truck roof', 'can you make a dragon flying over Delhi', 'please generate a sunset at the beach', 'ek ladka bike chalate hue bana do', 'पहाड़ पर बैठी लड़की बनाओ'])(
    'may be a scene to make: %s',
    (text) => expect(makesSomething(text)).toBe(true),
  );

  it.each(['what is a black hole', 'mujhe resume ke tips do', 'the truck roof is leaking, what should I do'])('not a request to make something: %s', (text) =>
    expect(makesSomething(text)).toBe(false),
  );

  it('asks in the language of the message', () => {
    expect(mediaChoiceQuestion('create a man standing on truck roof')).toMatch(/^Would you like an image or a video/);
    expect(mediaChoiceQuestion('ek ladka bike chalate hue bana do')).toMatch(/^Aap iski image chahte ho ya video\?/);
    expect(mediaChoiceQuestion('पहाड़ पर बैठी लड़की बनाओ')).toMatch(/^आप इसकी इमेज/);
  });

  it('knows its own question', () => {
    expect(askedMediaChoice(mediaChoiceQuestion('create a cat'))).toBe(true);
    expect(askedMediaChoice(`${mediaChoiceQuestion('ek billi bana do')}\n`)).toBe(true);
    expect(askedMediaChoice('Here is your image!')).toBe(false);
    expect(askedMediaChoice(undefined)).toBe(false);
  });

  it.each([
    ['image', 'image'],
    ['Image please', 'image'],
    ['photo bana do', 'image'],
    ['pic', 'image'],
    ['इमेज', 'image'],
    ['video', 'video'],
    ['video bana do 10 sec ki', 'video'],
    ['ek reel', 'video'],
    ['वीडियो', 'video'],
    ['gif', 'gif'],
    ['dono', undefined],
    ['image and video both', undefined],
    ['thanks', undefined],
  ] as const)('the answer "%s" picks %s', (answer, choice) => expect(mediaChoice(answer)).toBe(choice));
});
