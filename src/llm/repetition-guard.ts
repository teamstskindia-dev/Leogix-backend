/**
 * Spots a reply that has started looping: the same paragraph again and again, like "I am very
 * sorry, I am unable to solve this Sudoku…" written 200 times (Dec 2026: one reply had 227
 * apologies and 45,000 characters). The model is then stopped instead of being left to fill its
 * whole token allowance, or asked to continue.
 *
 * Lines are compared once complete. Code blocks, tables and short or mostly non-letter lines
 * ("------+------", "}", grid rows) are ignored, since they repeat legitimately.
 */
export class RepetitionGuard {
  // A long paragraph written a second time is already a loop
  static readonly LONG_LINE = 100;
  static readonly LONG_REPEATS = 2;
  // A shorter sentence needs a third copy
  static readonly MIN_LETTERS = 25;
  static readonly SHORT_REPEATS = 3;

  private text = '';
  private lineStart = 0;
  private inCode = false;
  private readonly counts = new Map<string, number>();
  tripped = false;
  // Where the repeated copy starts: the reply before it has no repetition
  cutAt?: number;

  /** Adds streamed text; true once the reply is looping. */
  push(chunk: string): boolean {
    if (this.tripped || !chunk) return this.tripped;
    this.text += chunk;
    let nl: number;
    while (!this.tripped && (nl = this.text.indexOf('\n', this.lineStart)) !== -1) {
      this.checkLine(this.text.slice(this.lineStart, nl), this.lineStart);
      this.lineStart = nl + 1;
    }
    return this.tripped;
  }

  /** Checks the last line (the reply may not end with a newline). */
  flush(): boolean {
    if (!this.tripped && this.lineStart < this.text.length) {
      this.checkLine(this.text.slice(this.lineStart), this.lineStart);
      this.lineStart = this.text.length;
    }
    return this.tripped;
  }

  private checkLine(line: string, start: number) {
    if (/^\s*(```|~~~)/.test(line)) {
      this.inCode = !this.inCode;
      return;
    }
    if (this.inCode || /^\s*\|/.test(line)) return;
    const key = line
      .toLowerCase()
      .replace(/[*_`#>~]/g, '')
      .replace(/^\s*(?:[-+•]|\d+[.)])\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const letters = key.replace(/[^\p{L}]/gu, '').length;
    if (letters < RepetitionGuard.MIN_LETTERS) return;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    const limit = key.length >= RepetitionGuard.LONG_LINE ? RepetitionGuard.LONG_REPEATS : RepetitionGuard.SHORT_REPEATS;
    if (count >= limit) {
      this.tripped = true;
      this.cutAt = start;
    }
  }
}

/** The reply up to where it started repeating itself (the whole reply when it doesn't). */
export function cutRepetition(content: string): { content: string; repeated: boolean } {
  const guard = new RepetitionGuard();
  guard.push(content);
  if (!guard.flush() || guard.cutAt === undefined) return { content, repeated: false };
  return { content: content.slice(0, guard.cutAt).trimEnd(), repeated: true };
}
