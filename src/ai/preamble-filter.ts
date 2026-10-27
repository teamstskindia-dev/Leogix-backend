/**
 * Now and then a model starts its reply with notes to itself about the instructions ("The user
 * writes in Hinglish, so I'll reply in Hinglish. The memory says…") before the real answer.
 * That opening paragraph is dropped before it reaches the user; everything else passes through.
 */
const META_OPENING =
  /^\s*(?:the user(?:'s)?\s+(?:writes|wrote|is writing|is asking|asks|asked|wants|wrote in|message|name)|the memory\s+(?:says|shows|mentions)|since the user|per the (?:instructions|system prompt)|according to (?:the|my) (?:instructions|memory)|i (?:should|will|need to|must)\s+(?:reply|respond|answer|write|use|address|greet)|let me (?:think|reply|respond|figure)|okay,?\s+so the user|so the user)\b/i;

// Enough of the reply to tell whether it opens with such a note (normal answers wait no longer)
const DECIDE_AT = 60;
// A note to itself is short: past this, it is the answer after all
const MAX_NOTE = 1200;

export class PreambleFilter {
  private buffer = '';
  private passing = false;
  private dropping = false;

  /** Text that is safe to show now ('' while still deciding). */
  push(text: string): string {
    if (this.passing) return text;
    this.buffer += text;
    if (!this.dropping) {
      if (this.buffer.trim().length < DECIDE_AT && !this.buffer.includes('\n')) return '';
      if (!META_OPENING.test(this.buffer)) return this.release();
      this.dropping = true;
    }
    // Drop up to the end of that opening paragraph
    const end = this.buffer.search(/\n\s*\n/);
    if (end !== -1) {
      this.buffer = this.buffer.slice(end).replace(/^\s+/, '');
      return this.release();
    }
    return this.buffer.length > MAX_NOTE ? this.release() : '';
  }

  /** At the end of the reply: whatever was held back (a reply that was only a note is kept). */
  flush(): string {
    return this.passing ? '' : this.release();
  }

  private release() {
    this.passing = true;
    const out = this.buffer;
    this.buffer = '';
    return out;
  }
}

/** The same check for a complete (non-streamed) reply. */
export function stripPreamble(text: string): string {
  const f = new PreambleFilter();
  const out = f.push(text) + f.flush();
  return out.trim() ? out : text;
}
