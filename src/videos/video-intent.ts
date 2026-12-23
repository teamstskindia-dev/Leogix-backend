import type { VideoAspectRatio } from './video-models.js';
import { asksYesOrNo, isHindiOrHinglish, isImageEditRequest } from '../images/image-intent.js';

const SPOKEN_LANGUAGES: [string, RegExp][] = [
  ['English', /\benglish\b|अंग्रेज़?ी/i],
  ['Hindi', /\bhindi\b|हिंदी|हिन्दी/i],
  ['Punjabi', /\bpunjabi\b/i],
  ['Marathi', /\bmarathi\b/i],
  ['Tamil', /\btamil\b/i],
  ['Telugu', /\btelugu\b/i],
  ['Bengali', /\bbengali|bangla\b/i],
  ['Gujarati', /\bgujarati\b/i],
  ['Kannada', /\bkannada\b/i],
  ['Malayalam', /\bmalayalam\b/i],
  ['Urdu', /\burdu\b/i],
  ['Spanish', /\bspanish\b/i],
  ['French', /\bfrench\b/i],
  ['Arabic', /\barabic\b/i],
];

/**
 * The language the clip's speech must be in: the one the user names ("in English", "Hindi mein
 * bolo"); otherwise the language they wrote in (English → English; Hindi or Hinglish → Hindi).
 * Fixed in code, so the planner can't swap an English request's dialogue to Hindi (27 Nov 2026).
 */
export function spokenLanguage(text: string): string {
  const named = SPOKEN_LANGUAGES.filter(([, re]) => re.test(text));
  // One language named: that one. Several ("English subtitles, Hindi voice"): leave it to the planner's reading of the words
  if (named.length === 1) return named[0][0];
  return isHindiOrHinglish(text) ? 'Hindi' : 'English';
}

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
  /\b(what(?:'s| is) in|describe|explain|summari[sz]e|transcri(?:be|pt)|how (?:to|do i|can i|should i)|tips?|tutorial|steps to|script for|write (?:a |me a )?(?:script|prompt|caption)|ideas? for|app|software|editor|editing|youtube channel|kya hai|samjhao|want to know|wants to know|janna (?:hai|chahta|chahti)|puchna (?:hai|chahta|chahti)|just asking|just curious)\b/i;

// "can you make videos? yes or no", "can create a video": asking whether Leo can, not asking it to
const ABILITY =
  /\b(?:can|could|will|would|is it possible|how can|how to)\s*(?:you|u|leo|we|i|it)?\b|\b(?:are|r)\s+(?:you|u)\s+able\b|\bdo(?:es)?\s+(?:you|u|leo)\s+(?:make|create|generate|support|produce|render|animate)\b|\b(?:sakte|sakti|sakta|sakenge|banate|banati|banata)\s*(?:ho|hai|hain)?\b|\bpossible hai\b/i;
const SUBJECT = /\b(?:of|with|showing|where|about|jisme)\b|\bfor\s+(?!me\b)\w+|["“]/i;
const ABILITY_WORDS = new Set(
  `can could will would you u leo we i it are r able to do does support is possible please pls also too really even any kya tum aap
  bhi sakte sakti sakta sakenge ban banate banati banata hai ho hain kar karo me an a the generate create make produce render animate video videos clip clips reel
  reels animation animations gif gifs yes or no one word 1 tell hey hi hii hie hello namaste yo sup want to know ask asking if whether check checking just enquiry inquiry info information help explain for mujhe janna puchna pata karna`.split(/\s+/),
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

// Numbers said in words: English and Hindi / Hinglish
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  ek: 1, teen: 3, char: 4, chaar: 4, panch: 5, paanch: 5, chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10, dus: 10,
  pandrah: 15, pandra: 15, bees: 20,
  'एक': 1, 'दो': 2, 'तीन': 3, 'चार': 4, 'पांच': 5, 'पाँच': 5, 'छह': 6, 'सात': 7, 'आठ': 8, 'नौ': 9, 'दस': 10,
};
const SECONDS_WORD = String.raw`(?:s|sec|secs|second|seconds|seconds?\s*ka|sec\s*ka)\b`;

// Not part of a word (Devanagari vowel signs are marks, not letters)
const NOT_IN_WORD_BEFORE = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const NOT_IN_WORD_AFTER = String.raw`(?![\p{L}\p{M}\p{N}])`;
// A length in Leo's reply: "10-second", "an 8 sec", "das second ka", "10 सेकंड का", "1-minute long".
// No bare "s": "your 80s disco video" is a decade, not a length.
const REPLY_LENGTH = new RegExp(
  String.raw`(?:${NOT_IN_WORD_BEFORE}(an?)\s+)?${NOT_IN_WORD_BEFORE}(?:\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')})[\s-]*` +
    String.raw`(?:secs?|seconds?|mins?|minutes?|सेकंड|सेकेंड|सेकण्ड|मिनट)` +
    String.raw`(?:[\s-]+(?:long|ka|ki|ke|wala|wali|wale|vala|vali|vale|का|की|के|वाला|वाली|वाले|लंबा|लंबी))?${NOT_IN_WORD_AFTER}`,
  'giu',
);
// A length still mentioned without a number ("a few seconds", "a minute-long clip"). Not "second"
// alone: "your second video" is an order.
const LENGTH_WORD = new RegExp(`${NOT_IN_WORD_BEFORE}(?:secs?|seconds|minutes?|सेकंड|सेकेंड|सेकण्ड|मिनट)${NOT_IN_WORD_AFTER}`, 'iu');

/**
 * The planner's reply without a length: "Here's your 10-second video!" became "Here's your video!".
 * It is written before the clip exists, so it can't know the length: on 11 Dec 2026 (prod) it said
 * "10-second" over a 4 second clip, right before the note saying 4. The length note says the length.
 * A length still mentioned some other way gives the plain `fallback` reply instead.
 */
export function replyWithoutLength(reply: string, fallback: string): string {
  let found = false;
  let cut = reply.replace(REPLY_LENGTH, (match: string, article: string | undefined, offset: number, whole: string) => {
    found = true;
    if (!article) return ' ';
    // "an 8-second video" → "a video", "a 10-second animated clip" → "an animated clip"
    const next = whole.slice(offset + match.length).trimStart();
    return ` ${article[0]}${/^[aeiou]/i.test(next) ? 'n' : ''} `;
  });
  if (!found) return LENGTH_WORD.test(reply) ? fallback : reply;
  cut = cut
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([!.,?;:।])/g, '$1')
    .replace(/,(?=[!.?;:।])/g, '')
    .trim();
  if (/^\p{Lu}/u.test(reply)) cut = cut.charAt(0).toUpperCase() + cut.slice(1);
  return cut.length >= 3 && !LENGTH_WORD.test(cut) ? cut : fallback;
}

/** Length asked for in seconds ("10 second", "8 sec ka", "15s", "das second", "10 सेकंड"), if any. */
export function guessVideoSeconds(text: string): number | undefined {
  const m = new RegExp(String.raw`\b(\d{1,2})\s*(?:-|\s)?${SECONDS_WORD}`, 'i').exec(text);
  if (m) return Number(m[1]);
  // ("do" = 2 is left out: "video bana do" would read as a length)
  const w = new RegExp(String.raw`\b(${Object.keys(NUMBER_WORDS).filter((k) => /^[a-z]+$/.test(k)).join('|')})[\s-]+${SECONDS_WORD}`, 'i').exec(text);
  if (w) return NUMBER_WORDS[w[1].toLowerCase()];
  const hindi = /(\d{1,2}|एक|दो|तीन|चार|पांच|पाँच|छह|सात|आठ|नौ|दस)\s*(?:सेकंड|सेकेंड|सेकण्ड)/.exec(text);
  if (hindi) return /^\d+$/.test(hindi[1]) ? Number(hindi[1]) : NUMBER_WORDS[hindi[1]];
  if (/\b(?:1|one|ek)\s*(?:min|minute)\b/i.test(text)) return 60;
  return undefined;
}

const SOUND_WORD = String.raw`(?:sound|sounds|audio|voice|voices|awaaz|awaz|aawaz|avaaz|aavaz)`;
const NO_SOUND = new RegExp(
  [
    // "without voice", "no sound", "bina awaaz ke", "without any audio"
    String.raw`\b(?:without|no|bina|bagair|bager|minus)\s+(?:any\s+|koi\s+)?${SOUND_WORD}\b`,
    // "silent video", "mute", "soundless"
    String.raw`\b(?:silent|silently|mute|muted|soundless|voiceless|no-sound|no-audio)\b`,
    // "awaaz nahi chahiye", "sound off", "voice mat dalo", "audio band"
    String.raw`\b${SOUND_WORD}\s+(?:nahi|nhi|nahin|mat|band|off|hata\w*|remove)\b`,
    String.raw`\b(?:remove|turn off|switch off|hata do|hatao)\s+(?:the\s+)?${SOUND_WORD}\b`,
  ].join('|') + '|बिना आवाज|आवाज़? (?:नहीं|मत)|म्यूट|साइलेंट',
  'i',
);

/** The user asks for a clip WITHOUT sound ("without voice", "silent", "bina awaaz ke", "mute"). */
export function wantsNoSound(text: string): boolean {
  return NO_SOUND.test(text);
}

/** The user wants sound: speech, a song, music or sound effects. */
export function wantsSound(text: string): boolean {
  if (wantsNoSound(text)) return false;
  return /\b(sound|audio|voice|voiceover|voice-over|speak|speaking|says?|saying|talk|talking|dialogue|narrat\w*|anchor|announc\w*|music|song|sing|singing|bolta|bolti|bole|bolte|bolni|bolna|awaaz|awaz|aawaz|gaana|gana|music ke saath)\b|आवाज़|आवाज|ऑडियो/i.test(text);
}

/**
 * What the message itself says about sound: false ("without voice"), true ("with music", "Hindi
 * voiceover") or undefined (nothing). It wins over the panel's Audio choice. Only words that name
 * the sound count, so "two people talking" with Silent chosen stays silent.
 */
export function soundInText(text: string): boolean | undefined {
  if (wantsNoSound(text)) return false;
  return /\b(?:sounds?|audio|voices?|voiceover|voice-over|dialogues?|narrat\w*|music|songs?|awaaz|awaz|aawaz|avaaz|aavaz|gaana|gaane|gana)\b|आवाज़|आवाज|ऑडियो|संगीत|गाना|गाने/i.test(text) ? true : undefined;
}

// A change to the clip just made: its language or sound, realism, length, camera, what to leave out
const VIDEO_CHANGE_TOPIC =
  /\b(hindi|english|punjabi|marathi|tamil|telugu|bengali|gujarati|language|bhasha|audio|voice|awaaz|awaz|sound|music|gaana|narrat\w*|anchor|real|realistic|asli|seconds?|sec|lamba|lambi|angle|angles|zoom|slow|fast|camera|drone|shot|background|nature|colou?r|light|lights)\b|हिंदी|हिन्दी|आवाज़|आवाज/i;
const VIDEO_CHANGE_ASK =
  /\b(chahiye|chaiye|chiye|karo|kar do|krdo|kardo|kar de|banao|bana do|bana de|bnao|daalo|dalo|daal do|add|hona chahiye|honi chahiye|should be|make it|needs? to be|want|mat dikhao|mat dikhana|nhi dikhana|nahi dikhana|hatao|hata do)\b|चाहिए|करो|बनाओ/i;

/** Right after Leo's video: "Hindi audio chahiye", "real drone shot hona chahiye" asks for a changed clip. */
export function asksVideoChange(text: string): boolean {
  const t = text.trim();
  if (!t || /\?\s*$/.test(t) || NOT_A_CREATE_REQUEST.test(t)) return false;
  return VIDEO_CHANGE_TOPIC.test(t) && VIDEO_CHANGE_ASK.test(t);
}

// What happens next, or the same clip made longer: "part 2", "aage kya hua", "continue it"
const CONTINUE_VIDEO =
  /\b(?:part[\s-]*(?:2|3|4|two|three|four|do|teen)|(?:next|agla|second|dusra) part|continue|extend|what happens next|aage (?:badhao|badha do|ka|ki|kya|dikhao)|(?:make it|isko|ise|thoda|aur) (?:longer|lamba|lambi))\b|आगे (?:बढ़ाओ|का|की|क्या)|भाग (?:2|दो)/i;
// The clip already in the chat: "isme", "is video mein", "in this video"
const THAT_VIDEO = /\b(?:isme|ismein|isko|ise|iska|iski|iske|usme|usmein|usko|is video|this video|the video|same video|it)\b|इसमें|इसको|इसका|इसकी/i;

// Leo's clip named outright: "the video which u have created", "is video mein", "pichli wali video"
const NAMED_VIDEO =
  /\b(?:the|this|that|same|last|previous|earlier|is|iss|us|uss|isi|usi|wahi|wohi|pichl[iae]|pehl[iae]|purani|purana)\s+(?:wal[iae]\s+)?(?:video|clip|vdo)\b|\b(?:video|clip)\s+(?:which|that|jo|me|mein|mai|mei|main)\b|(?:इस|उस|पिछली|पिछले)\s+वीडियो|वीडियो\s+में/i;

/** The message names a video already in the chat ("the video which u have created", "is video mein"), not a new one. */
export const namesVideo = (text: string): boolean => NAMED_VIDEO.test(text);

// What an edit model can't do to Leo's clip: another framing or camera angle, or someone saying
// new words ("face dikhao", "close-up karo", "thoda door se", "angle badlo", "character bole '…'")
const RESHOOT =
  /\b(?:close[\s-]?ups?|zoom(?:\s?(?:in|out))?|angles?|closer|farther|further away|wide shot|face (?:dikha\w*|dekha\w*|show\w*|visible)|show (?:his|her|their|the) face|chehr[ae] (?:dikha\w*|dekha\w*)|(?:door|dur|paas|pas) se|dialogues?|dialog|bol(?:e|o|ta|ti|na|ega|egi|enge)|says?|speaks?)\b|चेहरा|क्लोज़|बोले|बोलो/i;

/** The change needs the shot made again ("redo"), not an edit: a close-up, zoom, angle or new spoken words. */
export function asksReshoot(text: string): boolean {
  const t = text.trim();
  if (!t || /\?\s*$/.test(t) || !RESHOOT.test(t)) return false;
  // "ek ladki ka close-up video banao" is a new video
  return !(isVideoRequest(t) && !THAT_VIDEO.test(t));
}

/**
 * What a message right after Leo's video does with that clip, from the words alone (the planner
 * decides when it is available): continue it, change it, or neither (a new video).
 */
export function previousVideoUse(text: string): 'edit' | 'continue' | undefined {
  const t = text.trim();
  if (!t || /\?\s*$/.test(t)) return undefined;
  if (CONTINUE_VIDEO.test(t)) return 'continue';
  // "ek billi ka video banao, background blue" is a new video; "is video mein background blue karo" is a change
  if (isVideoRequest(t) && !THAT_VIDEO.test(t)) return undefined;
  // Another length can't be an edit: an edited clip keeps its length
  if (guessVideoSeconds(t) !== undefined) return undefined;
  return asksVideoChange(t) || isImageEditRequest(t) ? 'edit' : undefined;
}

// Words that only ask for "a video" without saying of what: "video banao", "make a 10 second video"
const NO_SUBJECT_WORDS = new Set(
  `a an the me us my ek koi mujhe hume humein please pls plz bhai yaar sir ji jaldi new naya nayi one short small chhota chhoti
  video videos clip clips reel reels vdo vedio vidoe animation animated gif gifs short shorts
  generate create make produce render give show send banao bana do banado de banade bnao bna kar karo karke krke ke ka ki ko chahiye dikhao bhejo
  can could you u will would of for second seconds sec secs s min minute long lamba lambi wala wali`.split(/\s+/),
);

/** "video banao", "make a video", "Create a video of 10 second": asks for a video but says nothing about what it shows. */
export function lacksVideoSubject(text: string): boolean {
  const words = text.toLowerCase().replace(/\d+/g, ' ').split(/[^a-zऀ-ॿ]+/).filter(Boolean);
  if (/[ऀ-ॿ]/.test(text)) return false;
  return words.length > 0 && words.every((w) => NO_SUBJECT_WORDS.has(w));
}

/** The length the user gave earlier in the chat ("10 second ka video" … "ab isme fireworks add karo"), newest first. */
export function secondsFromContext(context?: string): number | undefined {
  if (!context) return undefined;
  const userLines = context.split('\n').filter((l) => l.startsWith('User:')).reverse();
  for (const line of userLines) {
    const seconds = guessVideoSeconds(line);
    if (seconds) return seconds;
  }
  return undefined;
}
