import type { AspectRatio, ImageStyle } from './image-models.js';

// Things a picture can be
const PICTURE = String.raw`(?:image|images|picture|pictures|pic|pics|photo|photos|photograph|illustration|logo|logos|poster|wallpaper|artwork|drawing|sketch|thumbnail|banner|icon|sticker|avatar|portrait|painting|meme|cartoon|graphic|flyer|invitation card|greeting card|card design|tasveer|tasvir|chitra|photu|foto)`;
// Asking to create one, in English or Hinglish
const CREATE = String.raw`(?:generate|create|make|draw|design|paint|render|produce|illustrate|imagine|give me|show me|send me)`;
const HINGLISH_CREATE = String.raw`(?:banao|bana do|banado|bana de|banade|bnao|bna do|bna de|banake do|bana ke do|bana kar do|banakar do|create karo|generate karo|design karo|chahiye|dikhao|bhejo)`;

const CREATE_REQUEST = [
  // "create an image of a cat", "make me a logo for my cafe", "generate 16:9 wallpaper"
  new RegExp(String.raw`\b${CREATE}\b.{0,60}?\b${PICTURE}\b`, 'i'),
  // "ek cat ki image banao", "logo bana do", "mujhe wallpaper chahiye"
  new RegExp(String.raw`\b${PICTURE}\b.{0,50}?\b${HINGLISH_CREATE}\b`, 'i'),
  // "draw a dragon", "paint a sunset over Goa", "sketch my cat"
  /^\s*(?:please\s+|pls\s+|can you\s+|could you\s+)?(?:draw|paint|sketch|illustrate)\b/i,
  // "image of a sunset", "picture of a tiger on the moon"
  new RegExp(String.raw`^\s*(?:an?\s+)?(?:image|picture|photo|illustration|drawing|painting)\s+of\b`, 'i'),
  // Hindi in Devanagari: "एक बिल्ली की तस्वीर बनाओ"
  /(?:तस्वीर|फोटो|इमेज|चित्र|लोगो|पोस्टर).{0,30}(?:बनाओ|बना दो|बनाइए|बना के दो)/,
];

// Asking about or advice on pictures, not asking for one
const NOT_A_CREATE_REQUEST =
  /\b(what(?:'s| is) in|describe|explain|analy[sz]e|summari[sz]e|caption|extract|ocr|read (?:the )?text|identify|recogni[sz]e|tell me about (?:this|the|that)|how (?:to|do i|can i|should i)|tips?|tutorial|steps to|prompt for|write (?:a |me a )?prompt|kya hai|kya likha|batao is|samjhao|want to know|wants to know|janna (?:hai|chahta|chahti)|puchna (?:hai|chahta|chahti)|just asking|just curious)\b/i;

// Asking whether Leo can, not asking it to: "can u generate image? yes or no", "do you make logos?"
const ABILITY =
  /\b(?:can|could|will|would|is it possible|how can|how to)\s*(?:you|u|leo|we|i|it)?\b|\b(?:are|r)\s+(?:you|u)\s+able\b|\bdo(?:es)?\s+(?:you|u|leo)\s+(?:support|offer|have|do|make|create|generate|draw|edit|produce)\b|\bis it possible\b|\b(?:sakte|sakti|sakta|sakenge|banate|banati|banata)\s*(?:ho|hai|hain)?\b|\bpossible hai\b/i;
const YES_OR_NO = /\b(?:yes or no|yes\/no|one word|1 word|haa?n ya naa?(?:hi)?)\b/i;
// "of a cat", "for my cafe", a quoted text: the user says what to make
const SUBJECT = /\b(?:of|with|showing|where|about|jisme)\b|\bfor\s+(?!me\b)\w+|["“]/i;
// Words that only ask about the ability; anything left over describes the picture
const ABILITY_WORDS = new Set(
  `can could will would you u leo we i it are r able to do does support edit offer have is possible please pls also too really even any
  kya tum aap bhi sakte sakti sakta sakenge ban banate banati banata hai ho hain kar karo me an a the generate create make draw design paint render produce
  illustrate imagine give show send image images picture pictures pic pics photo photos illustration illustrations logo
  logos poster posters drawing drawings art artwork ai tasveer photu hey hi hii hie hello namaste yo sup want to know ask asking if whether check checking just enquiry inquiry info information help explain for mujhe janna puchna pata karna`.split(/\s+/),
);

/** "can u generate gif, tell me yes or no": a question about Leo, whatever it mentions. Never makes anything. */
export function asksYesOrNo(t: string): boolean {
  return ABILITY.test(t) && YES_OR_NO.test(t);
}

export function asksIfLeoCan(t: string): boolean {
  if (!ABILITY.test(t)) return false;
  if (asksYesOrNo(t)) return true;
  if (SUBJECT.test(t)) return false;
  return t.toLowerCase().split(/[^a-z0-9]+/).every((w) => !w || ABILITY_WORDS.has(w));
}

// "Don't create any image", "stop generating", "image mat banao", "kuch mat banao", "discuss before
// creating", "pehle baat karte hain": the user says NOT to make anything now
const REFUSES_MEDIA = [
  /\b(?:don'?t|dont|do not|never|stop|no need to)\s+(?:create|creating|generate|generating|make|making|draw|drawing|send|sending)?\s*(?:any\s+|more\s+|an?\s+|the\s+|new\s+)?(?:images?|pictures?|photos?|pics?|videos?|clips?|reels?|logos?|designs?|anything)\b/i,
  /\bstop\s+(?:creating|generating|making)\b/i,
  /\b(?:images?|pictures?|photos?|pics?|videos?|clips?|reels?|logos?|designs?|kuch(?:\s+bhi)?)\s+(?:abhi\s+|ab\s+)?(?:mat|mt|na|nahi|nhi)\s+(?:banao|bana|banana|banaiye|bnao|bna|bnana|generate|create)\b/i,
  /\b(?:abhi|ab)\s+(?:kuch\s+)?(?:mat|mt)\s+(?:banao|bana|bnao|bna|generate|create)\b/i,
  /\bdiscuss\b.{0,60}\bbefore\b|\bbefore\b.{0,60}\bdiscuss/i,
  /\bpehle\s+(?:baat|discuss|discussion|samjh|plan)\b/i,
  /\b(?:sirf|only)\s+(?:baat|text|discuss|pucho|batao|conversation)\b/i,
  /(?:^|\s)मत\s+(?:बनाओ|बनाइए|बनाना)/,
];

/** The user says not to create anything now ("don't create any image", "pehle discuss karte hain"). */
export function refusesMedia(text: string): boolean {
  return REFUSES_MEDIA.some((r) => r.test(text));
}

// Common Hinglish words: a message written in Hindi with Latin letters
const HINGLISH_WORDS =
  /\b(?:banao|bana do|banade|bana de|bnao|bna de|bna do|mujhe|mera|meri|ek|ki|ka|ke|hai|karo|chahiye|chiye|aur|wala|wali|iski|iska|isko|isme|yeh|yee|bhai|nahi|nhi|mein|kar|kr|raha|rahi|aapka|aapki|ye)\b/i;

/** The message is in Hindi (Devanagari) or Hinglish. */
export function isHindiOrHinglish(text: string): boolean {
  return /[ऀ-ॿ]/.test(text) || HINGLISH_WORDS.test(text);
}

// A sentence where the planner talks about its own work ("The user requested a 10-second video.
// The prompt describes …") instead of to the user
const PLANNER_META = /\b(?:the user(?:'s)?|user (?:requested|asked|wants|wanted|said)|the prompt|this prompt)\b/i;

/** The planner's line without sentences about the request or the prompt, which are never meant for the user. */
export function stripPlannerMeta(text: string): string {
  return text
    .split(/(?<=[.!?।])\s+/)
    .filter((sentence) => !PLANNER_META.test(sentence))
    .join(' ')
    .trim();
}

// The AI models and providers behind a picture or a clip, and "model" itself: never named to the user
// ("Video 480p ke bajaye Veo model se banega", 22 Dec 2026)
const MODEL_NAME =
  /\b(?:veo|grok|happy\s?wan|wan|omni|gemini|seedance|seedream|kling|hailuo|minimax|sora|luma|pika|nano\s?banana|gpt(?:[-\s]?image)?|dall[-\s]?e|imagen|flux|midjourney|stable\s+diffusion|ideogram|recraft|qwen|openrouter|openai|anthropic|claude|x-?ai|models?)\b/gi;

/**
 * The line without its sentences that name an AI model or provider. A name the user wrote stays
 * ("Gemini rashi ka video", "fashion model ka video"): it is what they asked about, not Leo's tools.
 */
export function withoutModelNames(text: string, userText = ''): string {
  const theirs = (name: string) => new RegExp(String.raw`\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\b`, 'i').test(userText);
  return text
    .split(/(?<=[.!?।])\s+/)
    .filter((sentence) => ![...sentence.matchAll(MODEL_NAME)].some((m) => !theirs(m[0])))
    .join(' ')
    .trim();
}

/**
 * A planner's line for the user (reply or note), without sentences about the request or the prompt
 * or naming a model; if what's left answers a Hindi / Hinglish request in English, the fallback (in
 * the user's language).
 */
export function inUserLanguage(userText: string, reply: string, fallback: string): string {
  const clean = withoutModelNames(stripPlannerMeta(reply), userText);
  if (!clean) return fallback;
  if (isHindiOrHinglish(userText)) return isHindiOrHinglish(clean) ? clean : fallback;
  // An English request gets no Hindi / Hinglish reply ("Ye raha aapka jungle video" for an English
  // request, 27 Nov 2026). Two Hinglish words at least, so a stray "ka" in a name doesn't count.
  const hinglishWords = clean.match(new RegExp(HINGLISH_WORDS.source, 'gi'))?.length ?? 0;
  return /[ऀ-ॿ]/.test(clean) || hinglishWords >= 2 ? fallback : clean;
}

// Words of a written-out image prompt: how it looks, is lit and is shot
const VISUAL_TERMS =
  /\b(?:photo-?realistic|hyper-?realistic|ultra-?realistic|cinematic|golden hour|lighting|bokeh|depth of field|shallow focus|wide[- ]angle|close-?up|aerial view|bird'?s[- ]eye view|ultra[- ]detailed|highly detailed|8k|4k|\d{2,3} ?mm(?: lens)?|shot on|digital art|concept art|watercolou?r|oil painting|3d render|octane|unreal engine|studio light|soft light|backlit)\b/gi;
// "A photorealistic …", "An aerial view of …": a prompt that opens by describing a picture
const DESCRIBES_PICTURE =
  /^(?:a|an)\s+(?:photo-?realistic|hyper-?realistic|realistic|cinematic|high[- ]quality|highly detailed|detailed|3d|digital|watercolou?r|oil|vintage|close-?up|aerial|wide|top[- ]down|minimalist|professional)\b/i;
const MOVING = /\b(?:video|clip|reel|gif|animation|animated|motion|footage|slow-?mo)\b/i;

/**
 * A pasted image prompt without "create" or "banao" ("A photorealistic large outdoor billboard on
 * a highway, golden hour lighting…"): a description of one picture, not a question or a video.
 */
export function looksLikeImagePrompt(text: string): boolean {
  const t = text.trim();
  if (t.length < 60 || /\?\s*$/.test(t) || MOVING.test(t)) return false;
  const terms = new Set((t.match(VISUAL_TERMS) ?? []).map((w) => w.toLowerCase())).size;
  if (DESCRIBES_PICTURE.test(t)) return terms >= 1;
  // A shot list or storyboard (many lines) is text to discuss, not one picture
  return terms >= 3 && t.split('\n').filter((l) => l.trim()).length <= 3;
}

// Something built with code: a language, a framework, or a page / site / app to be built
const CODE_LANGUAGE =
  /\b(?:php|html5?|css3?|javascript|js|typescript|ts|jsx|tsx|react(?:\.?js)?|next\.?js|vue(?:\.?js)?|angular|svelte|node(?:\.?js)?|express|laravel|django|flask|python|java|kotlin|swift|flutter|dart|c\+\+|c#|golang|rust|ruby|rails|sql|mysql|bootstrap|tailwind|jquery|wordpress|shopify liquid|json|xml|yaml|api|backend|frontend|front-end|full-?stack)(?![\w+#])/i;
const CODE_THING =
  /\b(?:code|coding|program|script|function|class|component|website|web ?site|web ?page|webpage|web app|webapp|landing page|home ?page|login page|signup page|sign-?up page|contact page|about page|page|pages|site|portfolio site|app|application|dashboard|admin panel|form|template|layout|navbar|nav bar|footer|header section|hero section|ui|ux|frontend|backend|plugin|extension|bot|chatbot|api|endpoint|database|schema|query|algorithm|calculator|todo|to-do|crud|game)\b/i;
// A picture named outright: "website ka logo bana do", "landing page ka mockup image", "app icon image"
const EXPLICIT_PICTURE =
  /\b(?:image|images|picture|pictures|pic|pics|photo|photos|photograph|logo|logos|icon|poster|wallpaper|thumbnail|illustration|drawing|painting|sketch|artwork|sticker|avatar|tasveer|tasvir|photu|foto|png|jpe?g)\b|(?:तस्वीर|फोटो|इमेज|चित्र|लोगो|पोस्टर)/i;

/**
 * The user wants something built with code ("mujhe ek php ka page bana ke do with modern design
 * and layout", "create a landing page with a hero banner", "react login form banao"): a text answer
 * with the code, never a picture or video, unless they name a picture outright ("website ka logo").
 */
export function asksForCode(text: string): boolean {
  const t = text.trim();
  if (EXPLICIT_PICTURE.test(t)) return false;
  return CODE_LANGUAGE.test(t) || CODE_THING.test(t);
}

/** The user asks Leo to create a picture ("make an image of…", "logo banao", "draw a dragon"). */
export function isImageRequest(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || NOT_A_CREATE_REQUEST.test(t) || asksIfLeoCan(t) || asksForCode(t)) return false;
  return CREATE_REQUEST.some((r) => r.test(t)) || looksLikeImagePrompt(t);
}

// Words that may be about a picture, worth asking the intent model about ("realistic sa bana ke
// do", "image generate krke do bhai"); the model makes the actual call
const PICTURE_HINT = new RegExp(
  String.raw`\b(?:${PICTURE}|img|banner|design|realistic|render|visual|look like|dikhe|dikhao|dikhna)\b|(?:तस्वीर|फोटो|इमेज|चित्र|लोगो|पोस्टर|बैनर)`,
  'i',
);

/** The message might be asking for a picture in words the rules don't recognise. */
export function mentionsPictures(text: string): boolean {
  return PICTURE_HINT.test(text);
}

// Changing a picture: "remove the background", "make it anime style", "isko ghibli bana do"
const EDIT_REQUEST =
  /\b(remove|erase|delete|change|replace|swap|convert|turn (?:it|this|him|her|them|me)|make (?:it|this|him|her|them|me|the)|edit|add|put|insert|colori[sz]e|recolou?r|enhance|upscale|restore|sharpen|blur|retouch|background|bg|ghibli|anime|cartoon(?:ify)?|pixar|style|hata do|hatao|hata de|badlo|badal do|badal de|change karo|isko|isme|ise)\b/i;

/** With a picture attached (or just made): the user asks to change it rather than describe it. */
export function isImageEditRequest(text: string): boolean {
  const t = text.trim();
  if (t.length < 3 || NOT_A_CREATE_REQUEST.test(t) || asksIfLeoCan(t)) return false;
  return EDIT_REQUEST.test(t) || isImageRequest(t);
}

// Explicit art, cartoon, 3D or illustration styles requested by the user
const ILLUSTRATION_REQUEST =
  /\b(anime|cartoon|cartoonish|illustrat(?:e|ion)|painting|watercolou?r|oil paint|sketch|drawing|3d|pixar|ghibli|disney style|fantasy art|comic|manga|digital art|concept art|pixel art|chibi|clipart|clay(?:mation)?|plasticine|vector|flat (?:art|design|illustration)|line art|colo(?:u)?ring page|caricature|sticker|tattoo|avatar|mascot|charcoal|stained glass|pop art|abstract art|surreal art|low[- ]?poly|voxel|isometric|tarot|storyboard|t-?shirt (?:design|print)|album cover|animated|doodle|hand[- ]?drawn)\b/i;

/** The user explicitly asked for a non-photographic art, cartoon, 3D or illustration style. */
export function wantsIllustration(text: string): boolean {
  return ILLUSTRATION_REQUEST.test(text);
}

// At the usual size (1376x768) a group photo of 500 employees had even the front row's faces at
// about 25 px, the eyes a blur (24 Dec 2026). Only many people need it: one bird or one person is
// sharp at the usual size, which is already HD, so "hd", "high quality" or "4K" alone don't count
const HIGH_RES_REQUEST =
  /\b(?:group (?:photo|pic|picture|selfie|shot|image)s?|team (?:photo|pic|picture)s?|class photos?|crowds?|crowded|bh(?:ee|i)dh?|\d{2,}\s*\+?\s*(?:people|persons|employees|staff|students|members|guests|log|logon)|hundreds of people)\b|ग्रुप फ|भी[ड\u095C]/i;

/** The picture must be big to look sharp: a group photo or a crowd (many small faces). */
export function wantsHighRes(text: string): boolean {
  return HIGH_RES_REQUEST.test(text);
}

/** Best guess of the kind of picture from the words alone (used when the planner model is unavailable). */
export function guessImageStyle(text: string): ImageStyle {
  if (/\b(logo|icon|sticker|emblem|monogram|brand mark|mascot logo)\b/i.test(text)) return 'logo';
  if (/\b(poster|thumbnail|banner|flyer|quote|typography|infographic|invitation|greeting card|menu card|business card|certificate|saying|written|text|headline|caption on)\b|["“][^"”]{2,}["”]/i.test(text)) return 'text';
  if (wantsIllustration(text)) return 'illustration';
  return 'photo';
}

/** Best guess of the shape from the words alone. */
export function guessAspectRatio(text: string): AspectRatio {
  if (/\b(9:16|story|stories|reel|reels|status|shorts|phone wallpaper|mobile wallpaper|vertical|tall)\b/i.test(text)) return '9:16';
  if (/\b(16:9|youtube|thumbnail|banner|landscape|desktop wallpaper|laptop wallpaper|widescreen|cover photo|header|wide)\b/i.test(text)) return '16:9';
  if (/\b(3:4|poster|flyer|portrait)\b/i.test(text)) return '3:4';
  if (/\b(4:3)\b/i.test(text)) return '4:3';
  return '1:1';
}
