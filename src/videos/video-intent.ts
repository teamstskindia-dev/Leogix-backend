import type { VideoAspectRatio } from './video-models.js';
import { asksYesOrNo } from '../images/image-intent.js';

// Things a video can be
const VIDEO = String.raw`(?:video|videos|clip|clips|reel|reels|short|shorts|animation|animated video|gif|vlog|vdo|vedio|vidoe)`;
const CREATE = String.raw`(?:generate|create|make|produce|render|animate|give me|show me|send me)`;
const HINGLISH_CREATE = String.raw`(?:banao|bana do|banado|bana de|banade|bana ke do|banake do|bana kar do|banakar do|bnao|bna do|bna de|krke do|karke do|create karo|generate karo|chahiye|dikhao|bhejo)`;

const CREATE_REQUEST = [
  // "make a video of a cat", "generate a 10 second clip of rain in Mumbai"
  new RegExp(String.raw`\b${CREATE}\b.{0,60}?\b${VIDEO}\b`, 'i'),
  // "cat ka video banao", "ek reel bana do", "video generate krke do"
  new RegExp(String.raw`\b${VIDEO}\b.{0,50}?\b(?:${HINGLISH_CREATE}|generate|create|make)\b`, 'i'),
  // "video of a sunset at Goa beach"
  new RegExp(String.raw`^\s*(?:an?\s+)?(?:video|clip|animation)\s+of\b`, 'i'),
  // "animate this photo", "isko animate karo", "make it move"
  /\b(?:animate|animation bana|make (?:it|this|the (?:photo|picture|image)) move|move karwa|chalta hua bana)\b/i,
  // Hindi in Devanagari: "एक बिल्ली का वीडियो बनाओ"
  /(?:वीडियो|विडियो|क्लिप|रील).{0,30}(?:बनाओ|बना दो|बनाइए|बना के दो)/,
];

// About videos, not asking for one: "how to edit a video", "summarise this YouTube video", "best video editing app"
const NOT_A_CREATE_REQUEST =
  /\b(what(?:'s| is) in|describe|explain|summari[sz]e|transcri(?:be|pt)|how (?:to|do i|can i|should i)|tips?|tutorial|steps to|script for|write (?:a |me a )?(?:script|prompt|caption)|ideas? for|app|software|editor|editing|youtube channel|kya hai|samjhao)\b/i;

// "can you make videos? yes or no": asking whether Leo can, not asking it to
const ABILITY = /\b(?:can|could|will|would)\s+(?:you|u|leo)\b|\b(?:are|r)\s+(?:you|u)\s+able\b|\bdo(?:es)?\s+(?:you|u|leo)\s+(?:make|create|generate|support)\b|\b(?:sakte|sakti|sakta)\b/i;
const SUBJECT = /\b(?:of|for|with|showing|where|about|jisme)\b|["“]/i;
const ABILITY_WORDS = new Set(
  `can could will would you u leo are r able to do does support is it possible please pls also too really even any kya tum aap
  bhi sakte sakti sakta hai ho kar karo me an a the generate create make produce render animate video videos clip clips reel
  reels animation animations gif gifs yes or no one word 1 tell`.split(/\s+/),
);

function asksIfLeoCan(t: string): boolean {
  if (asksYesOrNo(t)) return true;
  if (!ABILITY.test(t) || SUBJECT.test(t)) return false;
  return t.toLowerCase().split(/[^a-z0-9]+/).every((w) => !w || ABILITY_WORDS.has(w));
}

/** The user asks Leo to make a video ("make a video of…", "ek reel bana do", "animate this photo"). */
export function isVideoRequest(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || NOT_A_CREATE_REQUEST.test(t) || asksIfLeoCan(t)) return false;
  return CREATE_REQUEST.some((r) => r.test(t));
}

/** The message asks for a GIF ("gif bana do", "animated gif of…", "जीआईएफ"). */
export function wantsGif(text: string): boolean {
  return /\bgifs?\b|जीआईएफ|जिफ/i.test(text);
}

/** The message mentions video at all: worth asking the intent model about. */
export function mentionsVideo(text: string): boolean {
  return new RegExp(String.raw`\b${VIDEO}\b|\banimat|वीडियो|विडियो`, 'i').test(text);
}

/** Shape from the words alone. */
export function guessVideoAspect(text: string): VideoAspectRatio {
  if (/\b(9:16|reel|reels|short|shorts|story|stories|status|tiktok|vertical|portrait|phone)\b/i.test(text)) return '9:16';
  if (/\b(1:1|square)\b/i.test(text)) return '1:1';
  return '16:9';
}

/** Length asked for in seconds ("10 second", "8 sec ka", "15s"), if any. */
export function guessVideoSeconds(text: string): number | undefined {
  const m = /\b(\d{1,2})\s*(?:-|\s)?(?:s|sec|secs|second|seconds|seconds?\s*ka|sec\s*ka)\b/i.exec(text);
  if (m) return Number(m[1]);
  if (/\b(?:1|one|ek)\s*(?:min|minute)\b/i.test(text)) return 60;
  return undefined;
}

/** The user wants sound: speech, a song, music or sound effects. */
export function wantsSound(text: string): boolean {
  return /\b(sound|audio|voice|speak|speaking|says?|saying|talk|talking|dialogue|music|song|sing|singing|bolta|bolti|bole|bolte|awaaz|awaz|aawaz|gaana|gana|music ke saath)\b/i.test(text);
}
