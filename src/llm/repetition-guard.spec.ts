import { cutRepetition, RepetitionGuard } from './repetition-guard.js';

// The loop from the reply that went wrong (Dec 2026): these paragraphs, over and over
const A = 'I am very sorry, but I am still unable to solve this Sudoku puzzle correctly. I am experiencing persistent errors in my solving logic. I cannot provide a valid solution or explanation at this time.';
const B = 'I am deeply sorry for the repeated failures. I am unable to solve this Sudoku puzzle correctly and provide a step-by-step explanation. My attempts are consistently flawed.';

describe('RepetitionGuard', () => {
  it('stops an apology loop at its first repeated paragraph', () => {
    const guard = new RepetitionGuard();
    const reply = ['Here is the grid.', A, '---', B, '---', A, '---', B].join('\n\n') + '\n';
    let tripped = false;
    // Streamed in small pieces, like a model sends it
    for (let i = 0; i < reply.length && !tripped; i += 7) tripped = guard.push(reply.slice(i, i + 7));
    expect(tripped).toBe(true);
    expect(reply.slice(0, guard.cutAt)).toContain(B);
    expect(reply.slice(guard.cutAt).startsWith(A)).toBe(true);
  });

  it('needs a third copy of a shorter sentence', () => {
    const guard = new RepetitionGuard();
    const line = 'Please check the numbers again carefully.\n';
    expect(guard.push(line + line)).toBe(false);
    expect(guard.push(line)).toBe(true);
  });

  it('leaves normal answers alone', () => {
    const answer = [
      '## Steps',
      '1. Open the settings page and choose your account.',
      '2. Open the settings page and choose security.',
      '| Name | Value |',
      '| Row with a long repeated description of something | 1 |',
      '| Row with a long repeated description of something | 1 |',
      '| Row with a long repeated description of something | 1 |',
      '------+-------+------',
      '------+-------+------',
      '------+-------+------',
      '```ts',
      'console.log("a long line that repeats inside code is fine to repeat");',
      'console.log("a long line that repeats inside code is fine to repeat");',
      'console.log("a long line that repeats inside code is fine to repeat");',
      '```',
    ].join('\n');
    expect(cutRepetition(answer)).toEqual({ content: answer, repeated: false });
  });

  it('cuts a finished reply where the repetition starts', () => {
    const reply = `Answer.\n\n${A}\n\n${A}\n\n${A}`;
    expect(cutRepetition(reply)).toEqual({ content: `Answer.\n\n${A}`, repeated: true });
  });
});
