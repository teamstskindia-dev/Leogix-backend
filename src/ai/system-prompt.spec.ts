import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import { CODING_PROMPT, CORE_SYSTEM_PROMPT, FILES_PROMPT, MATHS_PROMPT, SYSTEM_PROMPT } from './models.js';
import { systemPromptParts } from './system-prompt.js';

const extrasFor = (p: Parameters<typeof systemPromptParts>[0]) => systemPromptParts(p).extras ?? '';

describe('systemPromptParts', () => {
  it('a plain question gets only the shared part (~30% fewer prompt tokens)', () => {
    const out = systemPromptParts({ taskType: 'general', text: 'what is the capital of France?' });
    expect(out).toEqual({ core: CORE_SYSTEM_PROMPT, extras: undefined });
    expect(estimateTokens(CORE_SYSTEM_PROMPT)).toBeLessThan(estimateTokens(SYSTEM_PROMPT) * 0.75);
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

  it('adds the maths rules for maths, logic and Sudoku', () => {
    expect(extrasFor({ taskType: 'mathematical', text: 'integrate x^2' })).toContain(MATHS_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'what is 15% of 2400' })).toContain(MATHS_PROMPT);
    expect(extrasFor({ taskType: 'general', text: 'haan karo', sudoku: true })).toContain(MATHS_PROMPT);
  });

  it("follows up on Leo's last reply: a file or code block keeps its rules for \"add one more column\"", () => {
    const afterSheet = extrasFor({ taskType: 'general', text: 'ek column aur add karo', lastReply: '```xlsx\n# Budget\nItem,Amount\n```' });
    expect(afterSheet).toContain(FILES_PROMPT);
    expect(afterSheet).not.toContain(CODING_PROMPT);
    const afterCode = extrasFor({ taskType: 'general', text: 'isme dark mode bhi daalo', lastReply: '```html\n<html></html>\n```' });
    expect(afterCode).toContain(CODING_PROMPT);
    expect(afterCode).not.toContain(FILES_PROMPT);
  });

  it('the full prompt still has every rule, and every part is in it once', () => {
    for (const part of [CORE_SYSTEM_PROMPT, CODING_PROMPT, FILES_PROMPT, MATHS_PROMPT]) {
      expect(SYSTEM_PROMPT.split(part)).toHaveLength(2);
    }
  });
});
