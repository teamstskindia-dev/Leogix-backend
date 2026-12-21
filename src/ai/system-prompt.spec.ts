import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import {
  ABOUT_LEO_PROMPT,
  ATTACHED_FILES_PROMPT,
  CODING_PROMPT,
  CORE_SYSTEM_PROMPT,
  FILES_PROMPT,
  MATHS_PROMPT,
  MEDIA_PROMPT,
  SLIDES_PROMPT,
  SYSTEM_PROMPT,
} from './models.js';
import { systemPromptParts } from './system-prompt.js';

const extrasFor = (p: Parameters<typeof systemPromptParts>[0]) => systemPromptParts(p).extras ?? '';

describe('systemPromptParts', () => {
  it('a plain question gets only the shared part (about half the full prompt)', () => {
    const out = systemPromptParts({ taskType: 'general', text: 'what is the capital of France?' });
    expect(out).toEqual({ core: CORE_SYSTEM_PROMPT, extras: undefined });
    expect(estimateTokens(CORE_SYSTEM_PROMPT)).toBeLessThan(estimateTokens(SYSTEM_PROMPT) * 0.55);
    expect(estimateTokens(CORE_SYSTEM_PROMPT)).toBeLessThan(950);
  });

  it('adds the coding rules for coding tasks and code words', () => {
    expect(extrasFor({ taskType: 'coding', text: 'reverse a linked list' })).toContain(CODING_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'php ka login page banao' })).toContain(CODING_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'why does this error happen?' })).toContain(CODING_PROMPT);
  });

  it('adds the file rules for writing and file words', () => {
    expect(extrasFor({ taskType: 'writing', text: 'leave ke liye likh do' })).toContain(FILES_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'monthly budget ki excel sheet bana do' })).toContain(FILES_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'make a 5 slide presentation on AI' })).toContain(FILES_PROMPT);
  });

  it('a presentation gets the slides rules instead of the file rules', () => {
    const slides = extrasFor({ taskType: 'writing', text: 'make a 5 slide presentation on AI', slides: true });
    expect(slides).toContain(SLIDES_PROMPT);
    expect(slides).not.toContain(FILES_PROMPT);
  });

  it('adds the maths rules for maths, logic and Sudoku', () => {
    expect(extrasFor({ taskType: 'mathematical', text: 'integrate x^2' })).toContain(MATHS_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'what is 15% of 2400' })).toContain(MATHS_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'haan karo', sudoku: true })).toContain(MATHS_PROMPT);
  });

  it("follows up on Leo's last reply: a file or code block keeps its rules for \"add one more column\"", () => {
    const chatWith = (reply: string, text: string) => [{ role: 'user', content: 'budget banao' }, { role: 'assistant', content: reply }, { role: 'user', content: text }];
    const afterSheet = extrasFor({ taskType: 'general', text: 'ek column aur add karo', history: chatWith('```xlsx\n# Budget\nItem,Amount\n```', 'ek column aur add karo') });
    expect(afterSheet).toContain(FILES_PROMPT);
    expect(afterSheet).not.toContain(CODING_PROMPT);
    const afterCode = extrasFor({ taskType: 'general', text: 'isme dark mode bhi daalo', history: chatWith('```html\n<html></html>\n```', 'isme dark mode bhi daalo') });
    expect(afterCode).toContain(CODING_PROMPT);
    expect(afterCode).not.toContain(FILES_PROMPT);
  });

  it('adds the media rules when the chat is about pictures, videos or GIFs, or Leo made one', () => {
    expect(extrasFor({ taskType: 'general', text: 'kya tum video bana sakte ho?' })).toContain(MEDIA_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'can you make a logo for my shop?' })).toContain(MEDIA_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'image mat banao, pehle idea discuss karte hain' })).toContain(MEDIA_PROMPT);
    const afterPicture = [
      { role: 'user', content: 'ek sunset ki photo banao' },
      { role: 'assistant', content: '[Leo created a picture in this reply and the user saw it]' },
      { role: 'user', content: 'ye nahi bani kya?' },
    ];
    expect(extrasFor({ taskType: 'general', text: 'ye nahi bani kya?', history: afterPicture })).toContain(MEDIA_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'explain recursion simply' })).not.toContain(MEDIA_PROMPT);
  });

  it('adds the attached-file rules only when the chat has files', () => {
    expect(extrasFor({ taskType: 'summarization', text: 'summarise this', hasFiles: true })).toContain(ATTACHED_FILES_PROMPT);
    expect(extrasFor({ taskType: 'summarization', text: 'summarise this' })).not.toContain(ATTACHED_FILES_PROMPT);
  });

  it('adds how to introduce Leo for "who are you" and "what can you do"', () => {
    expect(extrasFor({ taskType: 'casual', text: 'tum kaun ho?' })).toContain(ABOUT_LEO_PROMPT);
    expect(extrasFor({ taskType: 'casual', text: 'what can you do?' })).toContain(ABOUT_LEO_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'who won the world cup in 2011?' })).not.toContain(ABOUT_LEO_PROMPT);
  });

  it('the shared part still says what Ask Leo can do, so a missed media or intro rule never becomes "I can\'t"', () => {
    expect(CORE_SYSTEM_PROMPT).toContain('create and edit images, short videos and GIFs');
    expect(CORE_SYSTEM_PROMPT).toContain('PDF, Word, Excel and PowerPoint');
  });

  it('the full prompt still has every rule, and every part is in it once', () => {
    for (const part of [CORE_SYSTEM_PROMPT, CODING_PROMPT, FILES_PROMPT, MATHS_PROMPT, MEDIA_PROMPT, ATTACHED_FILES_PROMPT, ABOUT_LEO_PROMPT]) {
      expect(SYSTEM_PROMPT.split(part)).toHaveLength(2);
    }
  });
});
