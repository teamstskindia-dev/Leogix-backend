import { HttpException, HttpStatus, Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from '../llm/openrouter.settings.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import { BILLING_HINT, isBillingError } from '../llm/billing.js';
import type { UserTier } from '../llm/llm.types.js';
import {
  affordableVideoModels,
  clipSeconds,
  closestVideoAspect,
  findVideoModel,
  maxVideoSeconds,
  VIDEO_ASPECT_RATIOS,
  VIDEO_MODELS,
  videoCostUsd,
  type VideoAspectRatio,
  type VideoModel,
} from './video-models.js';
import { inUserLanguage } from '../images/image-intent.js';
import { mediaPlannerModel } from '../images/image-generation.service.js';
import { guessVideoAspect, guessVideoSeconds, lacksVideoSubject, replyWithoutLength, secondsFromContext, spokenLanguage, wantsNoSound } from './video-intent.js';
import { parseRequirements, requirementsFromText, routeVideo, type RouteDecision, type VideoRequirements } from './video-router.js';
import { adaptVideoRequest, smartCinematicEnhancer } from './video-prompt-adapter.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import { VideoAnalyticsService } from './video-analytics.service.js';

/** What to film, decided from the user's request before any video model is called. */
export interface VideoPlan {
  aspectRatio: VideoAspectRatio;
  // Length asked for, in seconds (each model makes the closest length it supports)
  seconds: number;
  // The length written in this message, before any limit (the reply says when the clip is shorter)
  askedSeconds?: number;
  // Sound (speech, music, ambience) wanted
  audio: boolean;
  // Detailed English prompt for the video model
  prompt: string;
  // Short line shown with the video, in the user's language
  reply: string;
  // Not allowed: `reply` explains, nothing is generated
  blocked: boolean;
  // Nothing says what the clip should show: `reply` asks, nothing is generated
  ask?: boolean;
  // What the clip can't do of what was asked (several scenes, a real song, part 2…), in the user's language
  note?: string;
  method: 'llm' | 'rules';
  modelId?: string;
  // false: the picture is a storyboard, collage, plan or reference sheet; the clip films what it
  // describes instead of starting from it
  usePicture?: boolean;
  // What the clip must get right: drives the model choice, the exclusions and the quality check
  requirements?: VideoRequirements;
  // Models to try in order, from the router (absent: the old order in modelsToTry)
  route?: string[];
  routeReason?: string;
  routingMode?: 'smart' | 'planner' | 'legacy';
  // The planner LLM's own pick, kept for the analytics
  plannerModelId?: string;
  // Why no planner answered (the plan then comes from word rules), for the analytics
  plannerError?: string;
}

export type VideoStyleChoice = 'realistic' | 'cinematic' | 'vintage' | 'animation';
export type VideoCameraChoice = 'auto' | 'static' | 'dolly' | 'drone' | 'orbit' | 'pan';

/** Choices the user made in the "Create video" panel; they win over the planner's guesses. */
export interface VideoOptions {
  aspectRatio?: VideoAspectRatio;
  // The clip becomes a looping GIF: short, silent, one smooth motion
  gif?: boolean;
  // Explicit audio toggle from UI (false = silent/fast/cheap, true = with audio)
  audio?: boolean;
  style?: VideoStyleChoice;
  camera?: VideoCameraChoice;
}

export interface GeneratedVideo {
  data: Buffer;
  mediaType: string;
  model: VideoModel;
  seconds: number;
  costUsd?: number;
  latencyMs: number;
  fallbackCount: number;
  // Why the models tried first failed, for the admin log
  failures?: string[];
}

/** A job the provider accepted: what a restarted server needs to pick it up again. */
export interface SubmittedVideoJob {
  id: string;
  modelId: string;
  seconds: number;
}

/** One look at a provider job. */
export type VideoJobState =
  | { state: 'running'; status?: string }
  | { state: 'failed'; reason: string }
  | { state: 'done'; data: Buffer; mediaType: string; costUsd?: number };

/** The video model refused the request for content reasons: another model won't help. */
export class VideoBlockedError extends HttpException {
  constructor(
    message = "I can't create that video. Please try a different idea.",
    // What the provider said, for the admin log (never shown to the user)
    readonly detail?: string,
  ) {
    super({ statusCode: 422, code: 'video_blocked', message }, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/** No video could be made; `detail` keeps the provider's reason for the admin log. */
export class VideoFailedError extends ServiceUnavailableException {
  constructor(
    message: string,
    readonly detail?: string,
    // The key's limit / credits ran out: every other model would fail the same way
    readonly billing = false,
  ) {
    super(message);
  }
}

const HINGLISH =
  /\b(?:banao|bana do|banade|bana de|bnao|bna de|bna do|mujhe|mera|meri|ek|ki|ka|ke|hai|karo|chahiye|chiye|aur|wala|wali|iski|iska|isko|isme|yeh|yee|bhai|nahi|nhi|mein|kar|kr)\b/i;
const pickLanguage = (text: string, en: string, hinglish: string, hindi: string) =>
  /[ऀ-ॿ]/.test(text) ? hindi : HINGLISH.test(text) ? hinglish : en;

/** When the video models refuse a request: say why (often a famous character or a real person) in the user's language. */
export function blockedVideoReply(userText: string): string {
  return pickLanguage(
    userText,
    "I couldn't create that video: the video models block it, usually because it shows a famous copyrighted character or brand, a real person, or adult content. Describe an original scene instead and I'll make it.",
    'Ye video nahi ban paaya: video banane wale models ise block kar dete hain, aksar isliye ki isme koi famous copyrighted character, brand ya asli insaan hota hai. Apna original scene describe karo, main wo bana dunga.',
    'यह वीडियो नहीं बन पाया: वीडियो बनाने वाले मॉडल इसे ब्लॉक करते हैं, अक्सर इसलिए कि इसमें कोई मशहूर कॉपीराइट वाला कैरेक्टर, ब्रांड या असली इंसान होता है। अपना खुद का सीन बताइए, मैं वो बना दूँगा।',
  );
}

/** Saved as Leo's reply while the clip is being made, so a reopened chat says what is happening. */
export function videoPendingReply(userText: string, gif = false): string {
  if (gif) {
    return pickLanguage(
      userText,
      'Your GIF is being created. It usually takes about a minute; open this chat again in a moment to see it.',
      'Aapka GIF ban raha hai. Isme aam taur par ek minute lagta hai; thodi der baad ye chat dobara kholo.',
      'आपका GIF बन रहा है। इसमें आम तौर पर एक मिनट लगता है; थोड़ी देर बाद यह चैट फिर से खोलिए।',
    );
  }
  return pickLanguage(
    userText,
    'Your video is being created. It usually takes 1–2 minutes; open this chat again in a moment to watch it.',
    'Aapka video ban raha hai. Isme aam taur par 1–2 minute lagte hain; thodi der baad ye chat dobara kholo.',
    'आपका वीडियो बन रहा है। इसमें आम तौर पर 1–2 मिनट लगते हैं; थोड़ी देर बाद यह चैट फिर से खोलिए।',
  );
}

/** The clip was made but could not be turned into a GIF: it is given as a video instead. */
export function gifFallbackReply(userText: string): string {
  return pickLanguage(
    userText,
    "Here's your animation as a short video (it couldn't be turned into a GIF this time).",
    'Ye raha aapka animation, chhote video ke roop mein (is baar GIF mein convert nahi ho paaya).',
    'यह रहा आपका एनिमेशन, छोटे वीडियो के रूप में (इस बार GIF में नहीं बदल पाया)।',
  );
}

/** When the clip could not be made (the allowance is given back). */
export function failedVideoReply(userText: string): string {
  return pickLanguage(
    userText,
    "Sorry, the video couldn't be created this time. It wasn't counted against your daily limit; please try again.",
    'Maaf kijiye, is baar video nahi ban paaya. Ye aapki daily limit mein nahi gina gaya; dobara try karo.',
    'माफ़ कीजिए, इस बार वीडियो नहीं बन पाया। यह आपकी रोज़ की सीमा में नहीं गिना गया; फिर से कोशिश कीजिए।',
  );
}

/** The delivered clip still misses something important (quality check): it is not counted against the daily limit. */
export function notCountedNote(userText: string): string {
  return pickLanguage(
    userText,
    "(This one may not show everything you asked for, so it wasn't counted against your daily limit. Try rephrasing or regenerate.)",
    '(Isme shayad aapki maangi har cheez nahi aa paayi, isliye ye aapki daily limit mein nahi gina gaya. Dobara likh kar ya regenerate karke try karo.)',
    '(इसमें शायद आपकी माँगी हर चीज़ नहीं आ पाई, इसलिए यह आपकी रोज़ की सीमा में नहीं गिना गया। दोबारा लिखकर या रीजनरेट करके कोशिश कीजिए।)',
  );
}

/** A clip still unfinished long after it started: the job was lost (e.g. a server restart). */
export function lostVideoReply(pendingText: string): string {
  return pickLanguage(
    pendingText,
    "Sorry, this video couldn't be finished. Please ask again to create it.",
    'Maaf kijiye, ye video poora nahi ban paaya. Dobara bolo, main phir se bana dunga.',
    'माफ़ कीजिए, यह वीडियो पूरा नहीं बन पाया। फिर से कहिए, मैं दोबारा बना दूँगा।',
  );
}

/** "video banao" with nothing to go on: ask what the clip should show. */
export function askSubjectReply(userText: string, gif = false): string {
  return gif
    ? pickLanguage(
        userText,
        'Sure! What should the GIF show? For example: "a cat dancing" or "Happy Diwali with diyas".',
        'Zaroor! GIF mein kya dikhana hai? Jaise: "naachti hui billi" ya "diyon ke saath Happy Diwali".',
        'ज़रूर! GIF में क्या दिखाना है? जैसे: "नाचती हुई बिल्ली" या "दीयों के साथ हैप्पी दिवाली"।',
      )
    : pickLanguage(
        userText,
        'Sure! What should the video show? For example: "a tiger walking through a forest at sunrise" or "a 10 second Diwali celebration with fireworks".',
        'Zaroor! Video mein kya dikhana hai? Jaise: "subah jungle mein chalta hua tiger" ya "10 second ka Diwali celebration, fireworks ke saath".',
        'ज़रूर! वीडियो में क्या दिखाना है? जैसे: "सुबह जंगल में चलता हुआ बाघ" या "10 सेकंड का दिवाली जश्न, आतिशबाज़ी के साथ"।',
      );
}

/**
 * The clip came out shorter than asked: the plan's limit, a model that only makes a few lengths
 * (Veo: 4, 6 or 8 seconds), or a backup model. It used to say the model with sound "can only make it
 * this long", which was wrong: Veo makes 8 seconds, just not 5 (Dec 2026).
 */
export function lengthNote(userText: string, asked: number, made: number, limit: number, lengths?: number[]): string {
  if (made >= limit) {
    return pickLanguage(
      userText,
      `(You asked for ${asked} seconds; one video can be up to ${limit} seconds right now, so this one is ${made} seconds.)`,
      `(Aapne ${asked} second maange the; abhi ek video max ${limit} second ka ban sakta hai, isliye ye ${made} second ka hai.)`,
      `(आपने ${asked} सेकंड माँगे थे; अभी एक वीडियो ज़्यादा से ज़्यादा ${limit} सेकंड का बन सकता है, इसलिए यह ${made} सेकंड का है।)`,
    );
  }
  // Only a few lengths, and not the one asked for within the limit: say which lengths there are
  if (lengths && lengths.length <= 4 && !lengths.some((d) => d === asked && d <= limit)) {
    const list = (or: string) => `${lengths.slice(0, -1).join(', ')} ${or} ${lengths.at(-1)}`;
    // A length at least as close was over the plan's limit: say so, or "why not 6?" stays open
    const cut = lengths.some((d) => d > made && d > limit && Math.abs(d - asked) <= Math.abs(made - asked));
    return pickLanguage(
      userText,
      `(You asked for ${asked} seconds; this kind of video comes in ${list('or')} seconds${cut ? `, and one video can be up to ${limit} seconds right now` : ''}, so this one is ${made} seconds.)`,
      `(Aapne ${asked} second maange the; is tarah ka video ${list('ya')} second ka hi banta hai${cut ? `, aur abhi ek video max ${limit} second ka ban sakta hai` : ''}, isliye ye ${made} second ka hai.)`,
      `(आपने ${asked} सेकंड माँगे थे; इस तरह का वीडियो ${list('या')} सेकंड का ही बनता है${cut ? `, और अभी एक वीडियो ज़्यादा से ज़्यादा ${limit} सेकंड का बन सकता है` : ''}, इसलिए यह ${made} सेकंड का है।)`,
    );
  }
  return pickLanguage(
    userText,
    `(You asked for ${asked} seconds; this time it came out ${made} seconds long.)`,
    `(Aapne ${asked} second maange the; is baar ye ${made} second ka bana hai.)`,
    `(आपने ${asked} सेकंड माँगे थे; इस बार यह ${made} सेकंड का बना है।)`,
  );
}

const PLANNER_GUIDE = `You plan a short video clip for an AI video generator. Read the user's request (English, Hindi or Hinglish) and reply with JSON only:
{"aspect_ratio": "16:9|9:16|1:1", "seconds": 5, "audio": false, "model": "<id from the list>", "prompt": "...", "requirements": {"subject": "", "action": "", "camera": "", "setting": "", "style": "realistic", "must_show": [], "avoid": [], "complexity": "simple", "priorities": []}, "reply": "...", "note": "", "ask": false, "blocked": false}

- aspect_ratio: the shape the user asked for; otherwise 9:16 for reels, shorts, stories, status and phone videos; 1:1 for square posts; else 16:9.
- seconds: the length the user asked for, in this message or earlier in the conversation; otherwise 5.
- audio: true by default: every clip has sound. false only when the user asks for a clip without sound or voice ("without voice", "no sound", "silent", "mute", "bina awaaz", "awaaz nahi chahiye"). When audio is true, end "prompt" with one short sentence describing the sound: the natural ambient sounds of the scene and fitting background music (none if the user says no music), plus the spoken lines when someone should speak (see Speech below). Never invent speech the user did not ask for.
- prompt: a detailed English prompt for the generator, 40 to 100 words (a simple everyday request toward 40, a detailed one toward 100; up to 150 when characters act and speak), whatever language or spelling the user wrote in (Hindi, Hinglish, broken English, typos, very short or very long messages): work out what they mean and write it clearly. Never add other locations, unrelated characters or objects the user did not ask for; DO add the natural behaviour and the small turn of events that the situation itself implies in real life (see Acting below). Improve how it is filmed and how it looks. Cover the subject, what moves and how (the action developing from start to end, not one motion repeated), the camera, the setting, lighting, mood and style (realistic, cinematic, anime, 3D cartoon). Keep every detail the user gave. Words someone must say go in double quotes, copied exactly (keep their language). Negative constraints: when the user says NOT to show something ("nature mat dikhao", "no text", "avoid cartoons", "don't include people", "yee sab nhi dikhana"), you MUST strictly omit and exclude those elements from the prompt. Never put in things the user explicitly asked to leave out. Speech: when the user wants a narration, voiceover, news anchor, dialogue or someone speaking, write the actual lines to be spoken in double quotes, in the spoken language given below (Hindi is written in Devanagari, e.g. "नमस्कार, भारत टाइम्स में आपका स्वागत है"), taken from the narration or script they gave (here or earlier in the conversation), shortened to fit the clip (about 2 to 3 words per second), and say who speaks, in which language and in what tone ("a warm, emotional female voice narrates in Hindi: ..."). Never leave speech as just "someone speaking in Hindi".
  Keep it focused: video models get confused by crowded prompts. One main subject or group, one situation that develops from start to end in 2 or 3 clear beats, and one camera move (or two blended smoothly). Fit it to the length: about one beat per 3 seconds. A 4 to 5 second clip shows ONE moment done well and big in frame (e.g. the batsman's powerful swing and the ball flying off the bat), not the whole story (no bowling run-up, then the shot, then the crowd, then a celebration). When the user lists many separate effects or elements, keep the one or two that matter most to them and describe those well, instead of listing everything.
  Action / Sports / Sequences: Real users write multi-step ideas (e.g. "mouse playing cricket and hitting a six", "racing and winning"). AI video generators CANNOT show multi-step sequences in a 4-second clip. You MUST translate their intent into the SINGLE MOST EXCITING CLIMAX MOMENT of that action: for hitting a six, show an intense dynamic shot of the batsman mid-swing, powerful impact connecting with the ball, the ball soaring into the sky with motion blur; for action/sports, show dynamic tracking, high energy motion, dramatic lighting. NEVER describe a static character waiting around.
  The generator makes ONE continuous shot, no scene cuts. Make it lively: the camera moves (slow push-in, pull-out, orbit around the subject, tracking, crane or drone rise), and when the user asks for different angles, zoom in / zoom out, cinematic or dynamic shots, combine those camera moves within the one shot so the view keeps changing. Say "static camera" only when the user asks for a still camera. A dance shows varied moves, not the same step repeated.
- Acting: whenever people, animals or characters are in the clip, direct them like actors in a real moment, not figures standing and talking. Think how people really behave in that situation and write it: body language and posture, facial expressions, where they look, gestures, and how the others react while one acts or speaks (nod, smirk, gasp, roll their eyes). Tell it as 2 or 3 beats with rough times across the clip: the setup, the moment it builds, and the natural turn or payoff such a situation has in real life. Example, gossiping about someone: the group huddles close and whispers, glancing left, right and over their shoulders to check nobody is listening; one leans in with a sly grin while the others smirk and nod; then one notices the person they are talking about walking up behind them, eyes go wide, a sharp whisper "Shh! He's right behind you!", everyone freezes, falls silent and straightens up with an innocent look. Keep the user's characters and setting; the turn comes from the situation, it is not a new scene.
- requirements: what the finished clip must get right, used to choose the model and to check the clip afterwards. subject: the main subject in a few words; action: what it does; camera: the camera move; setting: where; style: "realistic", "cinematic" (ads, product, travel, drone, film look), "animation" (anime, cartoon, 3D animation) or "stylised" (painting, sketch, pixel art); must_show: up to 5 short, visible things the user explicitly asked for that someone could check in the frames ("a red umbrella", "the girl waves"), never moods or sounds; avoid: the things the user said NOT to show, in a few words each; complexity: "simple" for an everyday clip, "detailed" for an ad, invitation, product or travel shot or a request with many details; priorities: up to 3 of realism, motion, cinematic, animation, detail, adherence, audio, most important first.
- use_picture: only matters when a picture is attached: true when the clip should start from that picture (bring it to life, a drone shot of that building); false when the picture is a storyboard, collage, comic strip, floor plan, sketch or reference sheet and the user wants a video of what it describes. Otherwise true.
- reply: one short friendly sentence to the user, in the same language and script they wrote in (Hinglish stays Hinglish in Latin letters; a Hinglish request never gets an English reply), naming only the subject, never the length (the app adds it when needed), e.g. "Here's your video of the kitten playing!" or "Ye raha aapka Diwali video!". The clip doesn't exist yet: never claim text on screen, a song or music, several angles or scenes, a famous style or anything else you can't be sure it will show. No questions.
- note: usually "". When the user asks for something a single clip can't do, one or two short sentences in their language saying what you did instead: several scenes, cuts, transitions or editing (one continuous shot with a moving camera instead); a specific real song, singer or film music (real songs can't be used; generic music or sound instead, or none); part two or continuing the exact previous clip (a new clip of the same scene, the exact clip can't be continued); exact text or a logo on screen (it may not come out accurate); the attached picture being drawn, sketched or built up piece by piece (the clip starts from the finished picture, so it brings that picture to life with motion instead). Never mention the length; the app handles that.
- "reply" and "note" are shown to the user word for word: talk to them, never about "the user", the request or the prompt.
- ask: true when neither the message nor the conversation says what the video should show (e.g. just "video banao", "make a video", or asking general video capability). Then "prompt" is "" and "reply" asks, in the user's language, what the video should show, with one or two short example ideas.
- blocked: true only for sexual content or nudity, anything sexual involving someone who may be a minor, realistic videos meant to deceive about a real person (fake news, made-up statements or acts by a politician, celebrity or other public figure), graphic gore, or hate symbols. Then "prompt" is "" and "reply" politely says you can't create that, in the user's language. Bringing the user's own photo of a person to life in an ordinary scene (walking, acting on a film set, dancing, a wedding, a greeting, keeping the same face) is NOT deceptive: plan it normally.
- Always answer with the JSON object above and nothing else, even when you won't make the clip (then "blocked": true). Never answer in sentences.
- model: the id of the video model below that will make the best clip for THIS request: match its "best for" to what the clip needs most (sound or speech → a model with sound; anime or cartoon → an animation model; cinematic product or travel shots → a cinematic model). For a simple everyday clip, prefer the faster and cheaper one. For a detailed, artistic or cinematic request (an invitation, an ad, a product or travel shot, many details described), choose the best quality in the list for what it needs, not the cheapest.`;

const modelList = (models: VideoModel[], seconds: number) =>
  '\n\nVideo models available for this user (id: best for; price for this clip; time):\n' +
  models.map((m) => `- ${m.id}: ${m.bestFor}; ~$${videoCostUsd(m, seconds).toFixed(2)}; ~${m.seconds}s`).join('\n');

const IMAGE_NOTE =
  '\n\nThe user\'s picture is attached: look at it carefully. Unless "use_picture" is false, the clip starts from it: describe exactly what it shows (the building, people, objects, colours, materials, signs and their text, surroundings) and the motion and camera that bring THAT picture to life, adding only what the user asks for. Never describe a different scene or replace what is in the picture.';
/**
 * Speech for a clip with sound: the language fixed in code, and dialogue written so the model can
 * tell who speaks. On 27 Nov 2026 an English request got Hindi lines, plus a narrator talking over
 * two animals, and it was unclear which one spoke.
 */
const SPEECH_NOTE = (language: string) =>
  `\n\nSpoken language for this clip: ${language}. Every spoken line (dialogue, narration, singing) is in ${language}` +
  (language === 'Hindi' ? ' (written in Devanagari)' : '') +
  ', and "reply" and "note" stay in the language the user wrote in.' +
  '\nDialogue between characters, so each voice matches its character and the lips match the words:' +
  '\n- At most 2 speaking characters (3 only if the user names 3), and NO narrator unless the user asks for one.' +
  '\n- They speak one at a time, in order, never over each other. Total speech about 2 words per second of clip, so it fits: a 8-second clip has about 15 words in all.' +
  '\n- Introduce each line with its speaker, how it looks and its voice, then the words in double quotes: The monkey, in close-up, mouth moving as it speaks, says in a high, cheeky male voice: "..." Then the parrot turns to the camera and replies in a raspy female voice: "...".' +
  '\n- Give each character one distinct voice and keep it; while one speaks, the others listen with closed mouths and react with their faces and bodies (see Acting).' +
  '\n- The tone of voice fits the moment: whispering when they gossip, a sharp hushed warning at the turn, and silence after it.' +
  '\n- Frame the speaking character close enough to see its mouth (medium or close shot), the camera moving to whoever speaks.';

// Asked again without the picture (the first call with it failed): plan from the words, don't
// describe or mention a picture you can't see
const IMAGE_UNSEEN_NOTE =
  '\n\nThe user attached a picture, but you cannot see it this time. The video model gets it as the first frame. Plan from the words alone: describe the people and things only as the user describes them ("the person in the picture"), with the motion and camera that bring it to life. Never say or imply you cannot see a picture: still answer with the JSON.';
const CONTEXT_NOTE = (context: string) =>
  `\n\nThe conversation so far, for context only. The video is for the user's LAST message: take names, places, products and details it refers to from here. ` +
  `When it is about Leo's latest picture or video ("same", "isko", "this", "yahi scene", "part 2", "more angles"), keep its subject, people, clothes, setting and style and change only what they ask. ` +
  `When Leo's latest picture is a storyboard, collage or plan, the video films the scenes it describes (the first or most important shot), not the collage itself.\n<conversation>\n${context}\n</conversation>`;

const GIF_NOTE =
  '\n\nThis clip becomes a looping GIF: "seconds" is 4 unless the user asked for a length; "audio" is false. Describe one simple, smooth, continuous motion with the subject staying in frame, a steady or gently moving camera, no cuts and no text, so it loops well. "reply" calls it a GIF.';

const defaultReply = (text: string, gif = false) =>
  gif ? pickLanguage(text, "Here's your GIF!", 'Ye raha aapka GIF!', 'यह रहा आपका GIF!') : pickLanguage(text, "Here's your video!", 'Ye raha aapka video!', 'यह रहा आपका वीडियो!');

// GIFs stay short: they loop, and a longer one gets slow to load
const GIF_SECONDS = 4;
const MAX_GIF_SECONDS = 6;

// One clip takes 30 seconds to a few minutes
const POLL_INTERVAL_MS = 5_000;
const JOB_TIMEOUT_MS = 8 * 60_000;
// The best model plus one backup
const MAX_ATTEMPTS = 2;

/**
 * Video generation: a small model plans the clip (shape, length, sound, a detailed prompt and the
 * best model for it within the plan's budget), then OpenRouter's asynchronous Video API makes it:
 * submit the job, poll until it is done, download the MP4.
 */
@Injectable()
export class VideoGenerationService {
  private readonly logger = new Logger(VideoGenerationService.name);
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);
  pollIntervalMs = POLL_INTERVAL_MS;
  private readonly config: VideoIntelligenceConfig;

  constructor(
    private readonly client: OpenRouterClient,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
    @Optional() @Inject(VIDEO_INTELLIGENCE_CONFIG) config?: VideoIntelligenceConfig,
    // Pass rates per model for the router; absent in tests
    @Optional() private readonly analytics?: VideoAnalyticsService,
  ) {
    this.config = config ?? loadVideoIntelligenceConfig();
  }

  /**
   * Orders the models for this plan from its requirements (see routeVideo): the cheapest model that
   * meets every need first. `exclude` / `maxCostUsd` narrow it for a retry.
   */
  route(plan: VideoPlan, tier: UserTier, fromImage: boolean, extra: { exclude?: string[]; maxCostUsd?: number } = {}): RouteDecision {
    return routeVideo({
      tier,
      seconds: plan.seconds,
      exactLength: plan.askedSeconds !== undefined,
      audio: plan.audio,
      fromImage,
      aspectRatio: plan.aspectRatio,
      requirements: plan.requirements ?? requirementsFromText(plan.prompt, plan.audio),
      stats: this.analytics?.modelStats(),
      minPassRate: this.config.minPassRate,
      minSamples: this.config.minSamples,
      ...extra,
    });
  }

  /** In smart mode the router decides the models; the planner's pick is kept for comparison. */
  private applyRouting(plan: VideoPlan, tier: UserTier, fromImage: boolean): VideoPlan {
    if (plan.blocked || plan.ask) return plan;
    if (this.config.routing !== 'smart') return { ...plan, routingMode: plan.method === 'llm' ? 'planner' : 'legacy' };
    const decision = this.route(plan, tier, fromImage);
    if (!decision.ranked.length) return { ...plan, routingMode: 'legacy' };
    return {
      ...plan,
      plannerModelId: plan.modelId,
      modelId: decision.ranked[0].id,
      route: decision.ranked.map((m) => m.id),
      routeReason: decision.reason,
      routingMode: 'smart',
    };
  }

  isConfigured() {
    return !!this.settings.apiKey;
  }

  async plan(
    text: string,
    fromImage: boolean,
    requestId: string,
    tier: UserTier = 'free',
    options: VideoOptions = {},
    context?: string,
    // The picture itself (data URL), so the planner sees what it shows instead of guessing
    image?: string,
  ): Promise<VideoPlan> {
    const gif = !!options.gif;
    // Said in this message, else earlier in the chat ("10 second ka video" … "isme fireworks bhi daalo")
    const said = guessVideoSeconds(text) ?? secondsFromContext(context);
    const seconds = Math.min(said ?? (gif ? GIF_SECONDS : 5), gif ? MAX_GIF_SECONDS : Infinity, maxVideoSeconds(tier));
    // Videos have sound by default if asked or unspecified; options.audio allows silent mode
    const audio = !gif && (options.audio !== undefined ? options.audio : !wantsNoSound(text));
    const fallbackRequirements = requirementsFromText(text, audio);
    if (options.style) fallbackRequirements.style = options.style === 'vintage' ? 'cinematic' : options.style;
    if (options.camera && options.camera !== 'auto') fallbackRequirements.camera = options.camera;
    const fallback: VideoPlan = {
      aspectRatio: options.aspectRatio ?? guessVideoAspect(text),
      seconds,
      audio,
      prompt: smartCinematicEnhancer(text.trim(), fallbackRequirements),
      reply: defaultReply(text, gif),
      blocked: false,
      method: 'rules',
    };
    // A GIF is short on purpose: no note about its length
    const written = gif ? undefined : guessVideoSeconds(text);
    if (written) fallback.askedSeconds = written;
    fallback.requirements = fallbackRequirements;
    fallback.modelId = this.modelsToTry(fallback, tier, fromImage)[0]?.id;
    // "video banao" with nothing in the chat to go on: ask what to show instead of inventing a scene
    if (!fromImage && !context?.trim() && lacksVideoSubject(text)) return { ...fallback, prompt: '', ask: true, reply: askSubjectReply(text, gif) };
    if (!this.client.isConfigured()) return this.applyRouting(fallback, tier, fromImage);
    const choices = affordableVideoModels(tier, seconds, fromImage);
    const primary = mediaPlannerModel(this.routingConfig, process.env.VIDEO_PLANNER_MODEL || process.env.IMAGE_PLANNER_MODEL);
    // A second, different cheap model when the first gives no usable plan (a refusal in prose, an
    // outage): without a plan the raw request goes to the video model unimproved
    const backup = process.env.VIDEO_PLANNER_FALLBACK_MODEL || (primary === this.routingConfig.classifier.llmModel ? 'anthropic/claude-haiku-5.5' : this.routingConfig.classifier.llmModel);
    try {
      const askPlanner = async (withPicture: boolean, model: string) => {
        const res = await this.client.complete({
        requestId: `${requestId}:video-plan`,
        model,
        // Describing a picture makes a long answer: cut short, the JSON would not parse
        maxTokens: withPicture ? 1500 : 1000,
        // Claude Haiku 5.5 thinks at "medium" effort unless told otherwise (OpenRouter models list):
        // the thinking used up max_tokens and the answer came back empty or cut, so no plan.
        // Filling in this JSON needs no thinking.
        reasoningEffort: 'none',
        temperature: 0.3,
        jsonMode: true,
        timeoutMs: withPicture ? 25_000 : 15_000,
        messages: [
          {
            role: 'system',
            content:
              PLANNER_GUIDE +
              modelList(choices, seconds) +
              (fromImage ? (withPicture && image ? IMAGE_NOTE : IMAGE_UNSEEN_NOTE) : '') +
              (gif ? GIF_NOTE : '') +
              (options.aspectRatio ? `\n\nThe user chose the shape ${options.aspectRatio}: use exactly that.` : '') +
              (options.style ? `\n\nThe user chose the visual style "${options.style}": make sure the prompt uses this aesthetic.` : '') +
              (options.camera && options.camera !== 'auto' ? `\n\nThe user chose camera movement "${options.camera}": direct the virtual camera using ${options.camera}.` : '') +
              (options.audio !== undefined ? `\n\nThe user chose audio: ${options.audio ? 'with sound' : 'silent / no audio'}.` : '') +
              (audio ? SPEECH_NOTE(spokenLanguage(text)) : '') +
              (context ? CONTEXT_NOTE(context) : ''),
          },
          {
            role: 'user',
            content:
              withPicture && image
                ? [
                    { type: 'text', text: text.slice(0, 2000) },
                    { type: 'image_url', image_url: { url: image } },
                  ]
                : text.slice(0, 2000),
          },
        ],
        });
        const content = res.content ?? '';
        try {
          return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
        } catch {
          // Keep what it said instead (often a refusal), so the log shows why
          // finish "length" = the answer was cut short; otherwise usually a refusal in prose
          throw new Error(`${model} did not answer with JSON (finish: ${res.finishReason ?? 'unknown'}): "${content.replace(/\s+/g, ' ').slice(0, 160)}"`);
        }
      };
      // Seeing the picture is best; then the words alone; then the backup model
      const attempts: [boolean, string][] = [
        ...(image ? ([[true, primary]] as [boolean, string][]) : []),
        [false, primary],
        ...(backup && backup !== primary ? ([[!!image, backup]] as [boolean, string][]) : []),
      ];
      let json: any;
      const reasons: string[] = [];
      for (const [withPicture, model] of attempts) {
        try {
          json = await askPlanner(withPicture, model);
          break;
        } catch (err) {
          reasons.push(`${model}${withPicture ? ' (with picture)' : ''}: ${(err as Error).message}`);
          this.logger.warn(`[${requestId}] Video planner failed (${reasons.at(-1)})`);
        }
      }
      if (!json) throw new Error(reasons.join(' | '));
      const asked = Number(json.seconds);
      // A length the user wrote ("10 second", here or earlier in the chat) is used as is; the
      // planner only fills in when they gave none in words (e.g. "same one but longer"), otherwise 5
      const wanted = said ?? (Number.isFinite(asked) && asked >= 1 ? Math.round(asked) : undefined);
      const ask = json.ask === true && !fromImage && typeof json.reply === 'string' && !!json.reply.trim();
      // Shown to the user as is: the same language and no-meta checks as the reply
      const note = typeof json.note === 'string' ? inUserLanguage(text, json.note.trim().slice(0, 400), '') : '';
      const plannerReply = inUserLanguage(text, typeof json.reply === 'string' ? json.reply.trim().slice(0, 300) : '', fallback.reply);
      // A clip's reply never states a length: it may come out shorter, and the length note says so
      const reply = ask || json.blocked === true ? plannerReply : replyWithoutLength(plannerReply, fallback.reply);
      const plan: VideoPlan = {
        aspectRatio: options.aspectRatio ?? VIDEO_ASPECT_RATIOS.find((r) => r === json.aspect_ratio) ?? fallback.aspectRatio,
        seconds: wanted ? Math.min(wanted, gif ? MAX_GIF_SECONDS : Infinity, maxVideoSeconds(tier)) : seconds,
        // Sound unless the user asked for none (the planner also catches phrasings the word rules miss)
        audio: audio && json.audio !== false,
        prompt: typeof json.prompt === 'string' && json.prompt.trim() ? json.prompt.trim().slice(0, 3000) : fallback.prompt,
        reply,
        blocked: json.blocked === true,
        ...(ask ? { ask: true } : {}),
        ...(fromImage && json.use_picture === false ? { usePicture: false } : {}),
        ...(note ? { note } : {}),
        method: 'llm',
      };
      if (written) plan.askedSeconds = written;
      plan.requirements = parseRequirements(json.requirements, text, plan.audio);
      // Only a model this user may use; otherwise the best default for the clip
      const chosen = affordableVideoModels(tier, plan.seconds, fromImage).find((m) => m.id === json.model);
      plan.modelId = chosen?.id ?? this.modelsToTry(plan, tier, fromImage)[0]?.id;
      return this.applyRouting(plan, tier, fromImage);
    } catch (err) {
      this.logger.warn(`[${requestId}] Video planner failed (${(err as Error).message}); using word rules`);
      return this.applyRouting({ ...fallback, plannerError: (err as Error).message.slice(0, 500) }, tier, fromImage);
    }
  }

  /**
   * The planner's model first, then a backup: the model with sound when sound was asked for,
   * otherwise the fastest one (all within the plan's budget).
   */
  modelsToTry(plan: VideoPlan, tier: UserTier, fromImage = false): VideoModel[] {
    // The router's order (smart mode): its first choice, then the next best as the backup
    if (plan.route?.length) {
      const allowed = affordableVideoModels(tier, plan.seconds, fromImage, plan.audio, plan.askedSeconds !== undefined);
      const routed = plan.route.map((id) => allowed.find((m) => m.id === id)).filter((m): m is VideoModel => !!m);
      if (routed.length) return routed.slice(0, MAX_ATTEMPTS);
    }
    const affordable = affordableVideoModels(tier, plan.seconds, fromImage, undefined, plan.askedSeconds !== undefined);
    // Grok first (cheapest, any length, makes sound too), Veo as the backup; a model whose sound
    // was turned off (VIDEO_MODEL_OVERRIDES) goes after one that makes it when sound is wanted
    const preferred: VideoModel[] = [VIDEO_MODELS.grokLite, VIDEO_MODELS.veoLite].sort((a, b) => (plan.audio ? Number(b.audio) - Number(a.audio) : 0));
    const ranked = [...preferred, ...affordable].filter((m) => affordable.some((a) => a.id === m.id));
    const chosen = plan.modelId ? findVideoModel(plan.modelId) : undefined;
    const ordered = [...(chosen && affordable.some((m) => m.id === chosen.id) ? [chosen] : []), ...ranked];
    const unique = ordered.filter((m, i) => ordered.findIndex((o) => o.id === m.id) === i);
    // The length asked for, exactly: models that can make it go first (Veo only makes 4, 6 or 8
    // seconds). With sound wanted, the model that makes sound stays first.
    const wanted = Math.min(plan.seconds, maxVideoSeconds(tier));
    const exact = (m: VideoModel) => m.durations.includes(wanted);
    const byLength = plan.audio ? unique : [...unique.filter(exact), ...unique.filter((m) => !exact(m))];
    return byLength.slice(0, MAX_ATTEMPTS);
  }

  /** Makes the clip with the chosen model, trying one backup when a model fails. */
  async generate(
    plan: VideoPlan,
    tier: UserTier,
    image?: string,
    onStatus?: (status: string) => void,
    onSubmitted?: (job: SubmittedVideoJob) => void,
  ): Promise<GeneratedVideo> {
    if (!this.isConfigured()) throw new ServiceUnavailableException('Video creation is not available right now.');
    const models = this.modelsToTry(plan, tier, !!image);
    const startedAt = Date.now();
    let lastError: Error = new ServiceUnavailableException('Could not create the video. Please try again.');
    const failures: string[] = [];

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const seconds = clipSeconds(model, plan, tier);
      try {
        const video = await this.callModel(model, plan, seconds, image, onStatus, onSubmitted);
        return { ...video, model, seconds, latencyMs: Date.now() - startedAt, fallbackCount: i, ...(failures.length ? { failures } : {}) };
      } catch (err) {
        if (err instanceof VideoBlockedError) throw err;
        if (err instanceof VideoFailedError && err.billing) throw err;
        lastError = err as Error;
        failures.push(`${model.id}: ${(err as { detail?: string }).detail || lastError.message}`.slice(0, 200));
        this.logger.warn(`Video model ${model.id} failed: ${lastError.message}${i + 1 < models.length ? '; trying the backup' : ''}`);
      }
    }
    if (lastError instanceof HttpException) throw lastError;
    // The provider's reason goes to the admin log; the user gets a plain message
    throw new VideoFailedError('Could not create the video right now. Please try again.', lastError.message.slice(0, 300));
  }

  private headers() {
    return {
      Authorization: `Bearer ${this.settings.apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': this.settings.appName,
      ...(this.settings.appUrl ? { 'HTTP-Referer': this.settings.appUrl } : {}),
    };
  }

  private failure(model: VideoModel, status: number, message: string): Error {
    // Content filters: the same request would be refused by any other model too
    if (/safety|moderation|content polic|inappropriate|violat|nsfw|prohibited|copyright|trademark|celebrit|public figure/i.test(message)) {
      return new VideoBlockedError(undefined, `${model.id}: ${message}`.slice(0, 300));
    }
    if (isBillingError(status, message)) {
      this.logger.error(`${BILLING_HINT} (videos): ${message}`);
      return new VideoFailedError('Video creation is temporarily unavailable.', `${model.id}: ${message}`.slice(0, 300), true);
    }
    return new Error(message.slice(0, 300));
  }

  private async submitJob(body: Record<string, unknown>) {
    const submit = await this.fetchImpl(`${this.settings.baseUrl}/videos`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const job: any = await submit.json().catch(() => ({}));
    return { submit, job, message: String(job?.error?.message ?? job?.error ?? `HTTP ${submit.status}`) };
  }

  /**
   * Polls a job once: still running, failed (with the provider's reason) or done (the clip is
   * downloaded). Used while waiting, and by VideoRecoveryService for a job a restart left behind.
   * A poll that doesn't get through counts as running (tried again later).
   */
  async checkJob(jobId: string, missingIsFailed = false): Promise<VideoJobState> {
    const poll = await this.fetchImpl(`${this.settings.baseUrl}/videos/${encodeURIComponent(jobId)}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (!poll?.ok) {
      // The provider no longer knows the job (when resuming one): it will never finish
      if (missingIsFailed && poll?.status === 404) return { state: 'failed', reason: 'job not found' };
      return { state: 'running' };
    }
    const state: any = await poll.json().catch(() => ({}));
    if (state.status === 'completed') {
      const content = await this.fetchImpl(`${this.settings.baseUrl}/videos/${encodeURIComponent(jobId)}/content?index=0`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(120_000),
      });
      if (!content.ok) throw new Error(`Video download failed (HTTP ${content.status})`);
      const type = content.headers.get('content-type') ?? '';
      const cost = Number(state.usage?.cost);
      return {
        state: 'done',
        data: Buffer.from(await content.arrayBuffer()),
        mediaType: /^video\/(mp4|webm|quicktime)$/.test(type) ? type : 'video/mp4',
        costUsd: Number.isFinite(cost) ? cost : undefined,
      };
    }
    if (['failed', 'cancelled', 'expired'].includes(state.status)) {
      return { state: 'failed', reason: String(state.error?.message ?? state.error ?? state.status) };
    }
    return { state: 'running', status: typeof state.status === 'string' ? state.status : undefined };
  }

  private async callModel(
    model: VideoModel,
    plan: VideoPlan,
    seconds: number,
    image?: string,
    onStatus?: (status: string) => void,
    onSubmitted?: (job: SubmittedVideoJob) => void,
  ) {
    // The prompt and optional fields as this model takes them (negative prompt, generate_audio)
    const adapted = adaptVideoRequest(model, plan.prompt, plan.audio, plan.requirements);
    const base = {
      model: model.id,
      duration: seconds,
      resolution: model.resolution,
      aspect_ratio: closestVideoAspect(model, plan.aspectRatio),
      ...(image && model.acceptsImage ? { frame_images: [{ type: 'image_url', image_url: { url: image }, frame_type: 'first_frame' }] } : {}),
    };
    let { submit, job, message } = await this.submitJob({ ...base, prompt: adapted.prompt, ...adapted.optional });
    // A 400 is not billed: when the API rejects an optional field, send the job once more without them
    if (submit.status === 400 && Object.keys(adapted.optional).length && /param|generate_audio|provider|negative|unsupported|not supported|unknown|unrecognized|invalid field/i.test(message)) {
      this.logger.warn(`Video model ${model.id} rejected optional fields (${message.slice(0, 200)}); sending without them`);
      ({ submit, job, message } = await this.submitJob({ ...base, prompt: adapted.promptWithoutOptional }));
    }
    if (!submit.ok || !job?.id) throw this.failure(model, submit.status, message);
    try {
      onSubmitted?.({ id: String(job.id), modelId: model.id, seconds });
    } catch {
      // Remembering the job is best effort; the clip is still made
    }

    const deadline = Date.now() + JOB_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const result = await this.checkJob(String(job.id));
      if (result.state === 'running') {
        if (result.status) onStatus?.(result.status);
        continue;
      }
      onStatus?.(result.state === 'done' ? 'completed' : 'failed');
      if (result.state === 'failed') throw this.failure(model, 200, result.reason);
      return { data: result.data, mediaType: result.mediaType, costUsd: result.costUsd };
    }
    throw new Error(`Video job ${job.id} took longer than ${JOB_TIMEOUT_MS / 60_000} minutes`);
  }
}
