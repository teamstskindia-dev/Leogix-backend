import { randomUUID } from 'node:crypto';
import { asksYesOrNo, isImageRequest } from '../images/image-intent.js';
import { isVideoRequest, wantsGif } from '../videos/video-intent.js';

/**
 * Presentations (PowerPoint). Leo writes the slides as text in a ```pptx block (SLIDES_PROMPT in
 * models.ts) and the page turns them into the file (frontend src/utils/slides.ts, slides-pptx.ts).
 * Here: which messages are about a presentation, the deck a follow-up changes, and the photos the
 * slides ask for.
 */

/** Writes and lays out the slides, on every plan (env SLIDES_MODEL). */
export const SLIDES_MODEL = 'anthropic/claude-sonnet-5.5';
/** Takes the photos (env SLIDES_PHOTO_MODEL); the image models' usual backup when it fails. */
export const SLIDES_PHOTO_MODEL = 'google/gemini-nano-banana-2.1';
/** New photos in one reply (env SLIDES_MAX_PHOTOS): the cover and one or two slides. */
export const SLIDES_MAX_PHOTOS = 3;

// ---------- Is this message about a presentation? ----------

const SLIDES = String.raw`(?:ppts?|pptx|power\s?point|presentations?|(?:slide|pitch)\s?decks?|slides?|slide\s?shows?)`;
const MAKE = String.raw`(?:make|create|generate|prepare|build|design|draft|write|convert|turn|need|want|give|send|get)`;
const HINGLISH_MAKE = String.raw`(?:bana\w*|bna\w*|taiyar|tayar|tyar|ready|chahiye|chiye|chaiye|de\s?(?:do|dena|de)|dedo|do|create|generate|make|design|prepare|krke|karke)`;
const PICTURE = String.raw`(?:image|images|picture|pictures|photo|photos|logo|icon|poster|thumbnail|wallpaper)`;

const rx = (source: string) => new RegExp(source, 'i');
const HAS_SLIDES = rx(String.raw`\b${SLIDES}\b`);
const MAKES_SLIDES = [
  // "make a 5 slide presentation on AI", "convert this pdf into a ppt"
  rx(String.raw`\b${MAKE}\b.{0,80}?\b${SLIDES}\b`),
  // "ek ppt ready krke do", "AI pe 4 slides bana do"
  rx(String.raw`\b${SLIDES}\b.{0,80}?\b${HINGLISH_MAKE}\b`),
  // "ppt on climate change", "10 slides about UPI"
  rx(String.raw`\b${SLIDES}\s+(?:on|about|for|regarding|pe|par|ke\s+(?:upar|baare|bare))\b`),
  /(?:पीपीटी|प्रेजेंटेशन|प्रस्तुति|स्लाइड).{0,60}(?:बना|तैयार|चाहिए|दो)/,
];
// About PowerPoint itself, or something else made from a presentation
const NOT_SLIDES = [
  rx(String.raw`\b(?:how (?:to|do|can|does|many)|what(?:'s| is| are)|which|why|kaise|kese|kya (?:hai|hota|hoti|hain)|matlab|meaning|difference|learn|sikh\w*|seekh\w*|course|install|download karna|shortcuts?|version|tips|skills?)\b.{0,60}\b${SLIDES}\b`),
  rx(String.raw`\b${SLIDES}\b.{0,40}\b(?:kaise|kese|kya (?:hai|hota|hoti|hain)|matlab|shortcuts?|skills?|tips)\b`),
  // "is ppt ka summary bana do", "convert this ppt to pdf"
  rx(String.raw`\b${SLIDES}\s+(?:ka|ki|ke|ko|se|mein|me|in|into|to|as)\s+(?:\S+\s+){0,4}?(?:summary|saar|notes|speech|script|pdf|word|docx?|excel|xlsx|video|explain|samjha\w*)\b`),
];
// A picture for a presentation: "make a background image for my presentation", "ppt ke liye ek logo bana do"
const PICTURE_FOR_SLIDES = [
  rx(String.raw`\b${PICTURE}\b.{0,30}\bfor\b.{0,30}\b${SLIDES}\b`),
  rx(String.raw`\b${SLIDES}\s+ke\s+liye\b.{0,40}\b${PICTURE}\b`),
];
// Pictures the user does not want ("image mt use krna", "without images"): not a picture to make
const NO_PICTURES = new RegExp(
  String.raw`\b(?:no|without|bina|koi\s+bhi)\s+(?:\S+\s+)?${PICTURE}\b|\b${PICTURE}\s+(?:\S+\s+)?(?:mat|mt|nahi|nahin|nhi|na)\b|\b(?:don'?t|do\s+not)\s+(?:use|add|put|include)\s+(?:any\s+)?${PICTURE}\b`,
  'gi',
);
// "3 page ki ppt", "5 slides": a presentation to make, whatever pictures it mentions
const SIZED = /\b\d+\s*-?\s*(?:pages?|slides?)\b/i;

// What a change to a presentation is about, or how it should look
const DECK_WORDS =
  /\b(?:theme|dark|light|colou?r\w*|background|bg|design|layout|font|style|look|cover|title|heading|subtitle|slide|page|pages|chart|graph|table|timeline|bullets?|points?|content|text|photos?|images?|pictures?|professional|corporate|elegant|nature|modern|simple|attractive|formal|creative|minimal|red|blue|green|pink|purple|orange|yellow|black|white|gold\w*|hindi|english|hinglish|short|shorter|longer|chh?ota|bada|lamba|zyada|jyada|kam|better|ach+h?[aei])\b/i;
const CHANGE_WORDS =
  /\b(?:change|update|edit|add|remove|delete|replace|swap|move|shorten|expand|improve|fix|translate|rewrite|redo|make it|badal\w*|badl\w*|hata\w*|daal\w*|dal\w*|jod\w*|likh\w*|theek|thik|sahi)\b/i;
const OTHER_FILE = /\b(?:pdf|word|docx?|excel|xlsx|csv|spreadsheet|e-?mail|code)\b/i;
// "slide 3", "the cover", "ppt": the message names a part of the deck, whatever else it asks for
const DECK_PART = rx(String.raw`\b(?:${SLIDES}|cover|theme|deck)\b`);

const deckOf = (text: string) => /```pptx\b[^\n]*\n([\s\S]*?)(?:\n```|$)/.exec(text)?.[1];

/**
 * The message asks for a presentation, or for a change to the one in this chat ("dark theme karo",
 * "slide 3 badlo"): Leo's slides model answers it. `earlier` is the chat before it.
 */
export function wantsSlides(text: string, earlier: { role: string; content: string }[] = []): boolean {
  const t = text.trim();
  const inChat = earlier.some((m) => m.role === 'assistant' && deckOf(m.content) !== undefined);
  if (HAS_SLIDES.test(t) || /पीपीटी|प्रेजेंटेशन|प्रस्तुति|स्लाइड/.test(t)) {
    if (asksYesOrNo(t) || NOT_SLIDES.some((r) => r.test(t))) return false;
    // Until 21 Dec 2026 "presentation ke liye 3 page ki ppt chahiye image mt use krna" counted as a picture
    const pictures = t.replace(NO_PICTURES, ' ');
    if (!SIZED.test(t) && PICTURE_FOR_SLIDES.some((r) => r.test(pictures))) return false;
    return MAKES_SLIDES.some((r) => r.test(t)) || (inChat && (DECK_WORDS.test(t) || CHANGE_WORDS.test(t)));
  }
  // Without the word: only right after Leo's deck, and not when something else is asked for
  const last = earlier.findLast((m) => m.role === 'assistant');
  if (!last || deckOf(last.content) === undefined) return false;
  if (/^(?:what|why|who|when|where|how|kya|kyu\w*|kaun|kon|kab|kahan?|kaise|kese)\b/i.test(t) || OTHER_FILE.test(t)) return false;
  if (!DECK_PART.test(t) && (isVideoRequest(t) || wantsGif(t) || isImageRequest(t))) return false;
  return DECK_WORDS.test(t) || CHANGE_WORDS.test(t);
}

/** The slides of the newest deck in these messages, and whether it is all there (long replies reach the model shortened). */
export function latestDeck(messages: { role: string; content: string }[]): { deck: string; whole: boolean } | undefined {
  const content = messages.findLast((m) => m.role === 'assistant' && deckOf(m.content) !== undefined)?.content;
  if (content === undefined) return undefined;
  const deck = deckOf(content)!.trim();
  return { deck, whole: /```pptx\b[^\n]*\n[\s\S]*?\n```/.test(content) && !content.endsWith('…') };
}

/** The deck a follow-up changes, when the chat the model sees no longer has all of it. */
export const currentDeckNote = (deck: string) =>
  `The presentation in this chat as it is now. If the user asks for a change to it, change this one:\n\`\`\`pptx\n${deck}\n\`\`\``;

// ---------- Photos ----------

const PHOTO_LINE = /^(\s*photo:\s*)(.*?)\s*$/i;
const READY = /\s*\[ready:([0-9a-f-]{36})\]/gi;

/** Ids of the photos already made for the decks in these texts. */
export function readyPhotos(texts: string[]): Set<string> {
  return new Set(texts.flatMap((t) => [...t.matchAll(READY)].map((m) => m[1].toLowerCase())));
}

/** The text without the marks of these photos (they could not be made). */
export const withoutPhotos = (text: string, ids: string[]) => ids.reduce((t, id) => t.replaceAll(` [ready:${id}]`, ''), text);

/**
 * Passes a streaming reply on, and starts a photo for every "photo: ..." line in its deck as soon
 * as that line is complete, so the photos are made while the rest is still being written. The line
 * goes out with the photo's id ("photo: ... [ready:<id>]"), which is how the page finds the photo
 * and how a later change to the deck keeps it instead of paying for a new one.
 */
export class DeckPhotos {
  /** Everything passed on so far. */
  text = '';
  private line = '';
  // The part of the current line not passed on yet: only a line that may be a photo line is held
  private held = '';
  private inDeck = false;
  private readonly started: { id: string; done: Promise<boolean> }[] = [];

  /**
   * @param known ids of photos already in this chat, kept as they are
   * @param max new photos at most (0: none, the slides are drawn without)
   * @param make makes one photo and saves it under this id; false when it could not
   */
  constructor(
    private readonly known: Set<string>,
    private readonly max: number,
    private readonly make: (id: string, description: string) => Promise<boolean>,
  ) {}

  push(chunk: string): string {
    let out = '';
    for (const part of chunk.split(/(?<=\n)/)) {
      this.line += part;
      this.held += part;
      if (part.endsWith('\n')) out += this.endLine();
      else if (!this.inDeck || !this.maybePhoto()) {
        out += this.held;
        this.held = '';
      }
    }
    this.text += out;
    return out;
  }

  /** The end of the reply: whatever was still held. */
  flush(): string {
    const out = this.endLine();
    this.text += out;
    return out;
  }

  get making(): boolean {
    return this.started.length > 0;
  }

  /** Waits for the photos; the ids that were made and those that were not. */
  async settle(): Promise<{ made: string[]; failed: string[] }> {
    const results = await Promise.all(this.started.map(async ({ id, done }) => ({ id, ok: await done.catch(() => false) })));
    return { made: results.filter((r) => r.ok).map((r) => r.id), failed: results.filter((r) => !r.ok).map((r) => r.id) };
  }

  private maybePhoto(): boolean {
    const start = this.line.trimStart().toLowerCase();
    return start.startsWith('photo:') || 'photo:'.startsWith(start);
  }

  private endLine(): string {
    const { line, held } = this;
    this.line = this.held = '';
    if (/^\s*```/.test(line)) this.inDeck = !this.inDeck && /^\s*```pptx\b/i.test(line);
    const photo = this.inDeck ? PHOTO_LINE.exec(line.trimEnd()) : null;
    if (!photo) return held;
    const ids = [...photo[2].matchAll(READY)].map((m) => m[1].toLowerCase());
    // Made earlier in this chat: kept
    if (ids.some((id) => this.known.has(id))) return held;
    const description = photo[2].replace(READY, '').trim();
    const end = line.endsWith('\n') ? '\n' : '';
    if (!description || this.started.length >= this.max) return `${photo[1]}${description}${end}`;
    const id = randomUUID();
    this.started.push({ id, done: this.make(id, description) });
    return `${photo[1]}${description} [ready:${id}]${end}`;
  }
}
