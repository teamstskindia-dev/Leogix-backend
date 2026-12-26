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
  editVideoModel,
  editVideoModels,
  findVideoModel,
  maxVideoSeconds,
  VIDEO_ASPECT_RATIOS,
  VIDEO_EDIT_BACKUP_MODEL,
  VIDEO_MODELS,
  videoCostUsd,
  type VideoAspectRatio,
  type VideoModel,
} from './video-models.js';
import { inUserLanguage } from '../images/image-intent.js';
import { mediaPlannerModel } from '../images/image-generation.service.js';
import { asksReshoot, guessVideoAspect, guessVideoSeconds, lacksVideoSubject, previousVideoUse, replyWithoutLength, secondsFromContext, soundInText, spokenLanguage } from './video-intent.js';
import { applyLocalEdit, canDrawText, canWriteText, clipInfo, removeAudio, type LocalVideoEdit } from './video-frames.js';
import { ffmpegPath } from './gif.js';
import { parseRequirements, requirementsFromText, routeVideo, type RouteDecision, type VideoRequirements } from './video-router.js';
import { adaptVideoRequest, fallbackVideoPrompt } from './video-prompt-adapter.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import { VideoAnalyticsService } from './video-analytics.service.js';
import {
  VideoPromptTypeService,
  type MatchedVideoEditType,
  type MatchedVideoPromptType,
  type VideoEditTypeMatch,
  type VideoPromptTypeMatch,
} from './prompt-types/video-prompt-type.service.js';
import { isLocalEditRoute, type LocalEditRoute } from './prompt-types/video-edit-type-catalog.js';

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
  // What is done with Leo's previous clip: changed ("make the shirt red"; `prompt` is only the
  // change), continued ("part 2"; the new clip starts from its last frame) or made again ("redo":
  // a close-up, zoom, another angle or new spoken words, which an edit can't make; the new clip
  // starts from its first frame, with Veo). Absent: a new video
  previous?: 'edit' | 'continue' | 'redo';
  // The clip to change, as a link the provider can download (edit only)
  sourceUrl?: string;
  // The kind of clip this is (video prompt types, pgvector: the closest type) and each available
  // model's score for it (0-10): the router puts the best-scoring model that can make the clip first
  promptType?: MatchedVideoPromptType;
  typeScores?: Record<string, number>;
  // The kind of change asked for in Leo's clip (video edit types, pgvector: the closest one)
  editType?: MatchedVideoEditType;
  // A change made on Leo's clip with ffmpeg (words on it, no sound, shorter, another shape): no AI
  // model, nothing paid. `prompt` then says what was changed
  localEdit?: LocalVideoEdit;
  // The face or person from the user's photo put into Leo's clip: an image model puts it into the
  // clip's first and last frames (`instruction`), then a new clip of the same scene starts from the
  // first and ends on the last. `lastFrame`: that last frame (data URL), set by AiService; absent
  // when it could not be made, then only the first frame is sent
  faceSwap?: { instruction: string; lastFrame?: string };
  // "redo" from another camera angle: an image model first redraws the clip's first frame from that
  // angle (`instruction`), then the new clip starts from that picture
  angleFrame?: { instruction: string };
}

/** Leo's latest clip in the chat, ready to be changed or continued. */
export interface PreviousVideo {
  // Short-lived link the video provider downloads it from
  url: string;
  seconds: number;
  hasAudio: boolean;
  aspectRatio: VideoAspectRatio;
  // JPEG data URL; absent when it could not be read (then the clip can be changed, not continued)
  lastFrame?: string;
  // What it was made from
  shows?: string;
  // The clip itself: changed with ffmpeg, or its first frame given the face from the user's photo
  data?: Buffer;
}

export type VideoStyleChoice = 'realistic' | 'cinematic' | 'vintage' | 'animation';
export type VideoCameraChoice = 'auto' | 'static' | 'dolly' | 'drone' | 'orbit' | 'pan';

/** Choices the user made in the "Create video" panel; they win over the planner's guesses. */
export interface VideoOptions {
  aspectRatio?: VideoAspectRatio;
  // The clip becomes a looping GIF: short, silent, one smooth motion
  gif?: boolean;
  // Audio choice from the panel (with sound unless the user picks Silent); words in the message win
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
  // Sound was wanted but the file has no sound track (checked with ffmpeg)
  missingSound?: boolean;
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

/** Sound was wanted but the finished file has none: said plainly, and not counted against the daily limit. */
export function missingSoundNote(userText: string): string {
  return pickLanguage(
    userText,
    "(This clip came out without sound, so it wasn't counted against your daily limit. Please try again.)",
    '(Is clip mein awaaz nahi aa paayi, isliye ye aapki daily limit mein nahi gina gaya. Dobara try karo.)',
    '(इस क्लिप में आवाज़ नहीं आ पाई, इसलिए यह आपकी रोज़ की सीमा में नहीं गिना गया। दोबारा कोशिश कीजिए।)',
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

/**
 * The planner asks about a change to Leo's clip ("slider remove krdo"), but its question can't be
 * shown (another language than the user's): this question instead. Until 22 Dec 2026 the reply
 * became "Here's your video!" with no video.
 */
export function askChangeReply(userText: string): string {
  return pickLanguage(
    userText,
    "What should I change in the video? Tell me a little more (what to add, remove or change) and I'll make it.",
    'Video mein kya badalna hai? Thoda detail mein batao (kya add karna, hatana ya badalna hai), main bana dunga.',
    'वीडियो में क्या बदलना है? थोड़ा विस्तार से बताइए (क्या जोड़ना, हटाना या बदलना है), मैं बना दूँगा।',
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
- prompt: a clear English prompt for the generator, about 40 to 60 words (up to 90 when characters speak, or when the request itself lists many details), whatever language or spelling the user wrote in (Hindi, Hinglish, broken English, typos, very short or very long messages): work out what they mean and write exactly that, clearly. Write ONLY what the user asked for: their subject, action, place and style. Never invent a story, a twist, an ending, extra people, animals or objects, props, weather or another location. What they left open stays plain and ordinary for that place ("boys playing cricket in a narrow gully" is a gully with boys, a bat and a ball: no stadium, no crowd, no floodlights). Say in plain words: the subject, what it does, where, the camera in a few words, and the light and style the user gave or the scene naturally has (realistic unless they say anime, 3D cartoon, cinematic…). No strings of style words ("8k, masterpiece, 35mm, volumetric lighting"). Keep every detail the user gave. Words someone must say go in double quotes, copied exactly (keep their language). Negative constraints: when the user says NOT to show something ("nature mat dikhao", "no text", "avoid cartoons", "don't include people", "yee sab nhi dikhana"), you MUST strictly omit and exclude those elements from the prompt. Never put in things the user explicitly asked to leave out. Speech: when the user wants a narration, voiceover, news anchor, dialogue or someone speaking, write the actual lines to be spoken in double quotes, in the spoken language given below (Hindi is written in Devanagari, e.g. "नमस्कार, भारत टाइम्स में आपका स्वागत है"), taken from the narration or script they gave (here or earlier in the conversation), shortened to fit the clip (about 2 to 3 words per second), and say who speaks, in which language and in what tone ("a warm, emotional female voice narrates in Hindi: ..."). Never leave speech as just "someone speaking in Hindi".
  Keep it focused: video models get confused by crowded prompts. One main subject or group doing one thing, with one camera move. Fit it to the length: a 4 to 5 second clip shows ONE action, big in frame; an 8 to 10 second clip at most two. When the user lists more than fits, keep what matters most to them and say in "note" what was left out.
  Action and sequences: when the user describes several steps ("mouse playing cricket and hitting a six", "racing and winning"), film the one moment that is the point of the request, as it happens (the mouse swings, the bat hits the ball, the ball flies up), not a character waiting for it. Add nothing around it that they did not ask for.
  The generator makes ONE continuous shot, no scene cuts. The camera does what the user asks; when they say nothing about it, one slow, simple move or a steady shot that keeps the subject clearly in view. When the user asks for different angles, zoom in / zoom out or dynamic shots, combine those camera moves within the one shot.
- Acting: people, animals and characters move and react naturally while they do what the user described: posture, gestures, facial expression, where they look; when they talk, faces and hands are alive, not stiff figures. No plot, no surprise, no new character and no line of dialogue the user did not ask for.
- requirements: what the finished clip must get right, used to choose the model and to check the clip afterwards. subject: the main subject in a few words; action: what it does; camera: the camera move; setting: where; style: "realistic", "cinematic" (ads, product, travel, drone, film look), "animation" (anime, cartoon, 3D animation) or "stylised" (painting, sketch, pixel art); must_show: up to 5 short, visible things the user explicitly asked for that someone could check in the frames ("a red umbrella", "the girl waves"), never moods or sounds; avoid: the things the user said NOT to show, in a few words each; complexity: "simple" for an everyday clip, "detailed" for an ad, invitation, product or travel shot or a request with many details; priorities: up to 3 of realism, motion, cinematic, animation, detail, adherence, audio, most important first.
- use_picture: only matters when a picture is attached: true when the clip should start from that picture (bring it to life, a drone shot of that building); false when the picture is a storyboard, collage, comic strip, floor plan, sketch or reference sheet and the user wants a video of what it describes. Otherwise true.
- reply: one short friendly sentence to the user, in the same language and script they wrote in (Hinglish stays Hinglish in Latin letters; a Hinglish request never gets an English reply), naming only the subject, never the length (the app adds it when needed), e.g. "Here's your video of the kitten playing!" or "Ye raha aapka Diwali video!". The clip doesn't exist yet: never claim text on screen, a song or music, several angles or scenes, a famous style or anything else you can't be sure it will show. No questions. The reply and the note never name an AI model or provider (Veo, Grok, Wan, Gemini, Omni…) or say which one makes the clip.
- note: usually "". When the user asks for something a single clip can't do, one or two short sentences in their language saying what you did instead: several scenes, cuts, transitions or editing (one continuous shot with a moving camera instead); a specific real song, singer or film music (real songs can't be used; generic music or sound instead, or none); part two or a change of an earlier clip when no "Previous video" section is given below (a new clip of the same scene instead); more actions or elements than fit in a few seconds (the main one is shown); exact text or a logo on screen (it may not come out accurate); the attached picture being drawn, sketched or built up piece by piece (the clip starts from the finished picture, so it brings that picture to life with motion instead). Never mention the length; the app handles that.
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
  '\n- Give each character one distinct voice and keep it; while one speaks, the others listen with closed mouths and react with their faces and bodies.' +
  '\n- The tone of voice fits what the user described (whispering when they gossip).' +
  '\n- Frame the speaking character close enough to see its mouth (medium or close shot), the camera moving to whoever speaks.';

// Asked again without the picture (the first call with it failed): plan from the words, don't
// describe or mention a picture you can't see
const IMAGE_UNSEEN_NOTE =
  '\n\nThe user attached a picture, but you cannot see it this time. The video model gets it as the first frame. Plan from the words alone: describe the people and things only as the user describes them ("the person in the picture"), with the motion and camera that bring it to life. Never say or imply you cannot see a picture: still answer with the JSON.';
/** The kind of clip pgvector matched: a hint for "requirements", never more than the user's words. */
const TYPE_NOTE = (type: MatchedVideoPromptType) =>
  `\n\nLeo's catalog reads this request as the kind of clip "${type.family}: ${type.name}" (usually ${type.style}). Use it only as a hint for "requirements" (style, priorities); the user's own words always win, and it adds nothing to the prompt.`;
const CONTEXT_NOTE = (context: string) =>
  `\n\nThe conversation so far, for context only. The video is for the user's LAST message: take names, places, products and details it refers to from here. ` +
  `When it is about Leo's latest picture or video ("same", "isko", "this", "yahi scene", "part 2", "more angles"), keep its subject, people, clothes, setting and style and change only what they ask. ` +
  `When Leo's latest picture is a storyboard, collage or plan, the video films the scenes it describes (the first or most important shot), not the collage itself.\n<conversation>\n${context}\n</conversation>`;

/**
 * Leo's latest clip can be changed or continued: until Dec 2026 every follow-up made a new clip from
 * the words alone, so "make the shirt red" came back with another person in another place.
 */
type PreviousUse = NonNullable<VideoPlan['previous']>;
const PREVIOUS_VIDEO_NOTE = (uses: PreviousUse[], local?: { kind: LocalEditRoute; clip: PreviousVideo }, shows?: string) =>
  '\n\nPrevious video: Leo\'s latest video in this chat can be used. Add "previous" to the JSON: ' +
  [...uses.map((u) => `"${u}"`), ...(local ? ['"local"'] : []), '"new"'].join(' or ') +
  '.' +
  (local ? LOCAL_NOTE(local.kind, local.clip) : '') +
  (uses.includes('edit')
    ? `\n- "edit": the user wants that same clip with something changed, added or removed (a colour, clothes, an object, the background, weather, light, style, ${uses.includes('redo') ? 'music or sound' : 'camera movement, the language or sound'}). A logo, text, a name or a print added on clothes or on anything in the clip ("dono ki shirt pe T logo lagao") is "edit" too, never "new". The clip itself goes to the model, so "prompt" is ONLY the change, as a short instruction of 10 to 40 words, ending with "Keep everything else exactly the same.": "Change the man's shirt to red. Keep everything else exactly the same." Do not describe the scene again and say nothing about the sound unless the sound is what changes; words to be spoken go in double quotes. "must_show" lists only the change. The style and camera chosen in the panel count only if the message asks for them.`
    : '\n- A change to that clip (a colour, an object, the background) is "new": describe the same scene again with that change.') +
  (uses.includes('continue')
    ? '\n- "continue": the user wants what happens next ("part 2", "aage badhao", "make it longer"). The new clip starts from the last frame of that one: "prompt" names the same subject and place in a few words and says what happens from that frame on, following what the user asks; when they don\'t say, the same action simply goes on.'
    : '') +
  (uses.includes('redo') ? REDO_NOTE(shows) : '') +
  '\n- "new": a different video, another take or version, or the same scene in another length or shape.';

/**
 * "Wahi shot dobara": what an edit model can't do. Grok kept the framing of the biscuit clip when
 * asked to show the face, and wrote "have this biscuit" as a subtitle instead of saying it (Dec 2026).
 */
const REDO_NOTE = (shows?: string) =>
  `\n- "redo": the same shot made again with what an edit can't do: the camera closer or farther, a close-up, zoom in or out, the face shown, another camera angle (from the front, the side, above, below), or someone saying new words ("character bole '…'", a dialogue, the lines in another language). An edit keeps the framing and can't make anyone speak (it only writes a subtitle), so these are always "redo", never "edit".` +
  ' The new clip starts from the first frame of that clip' +
  (shows ? `, which shows: "${shows.replace(/\s+/g, ' ').slice(0, 1200)}"` : '') +
  '. "prompt" describes that scene again (the same people, clothes, place, light and style) with the change: the camera ("the camera slowly moves in to a close-up of the man\'s face") or the spoken words in double quotes, saying who speaks. When a person is in the clip, end "prompt" with: "' +
  SAME_FACE +
  '" Add "frame_edit" only when the camera must look from another side or height (front, back, side, above, below): one English instruction for an image editor that gets that first frame and redraws it from that angle, keeping everything else, e.g. "Show this same scene from the front at eye level: the same man with the same face, hair and clothes, in the same shop and light." For a close-up, a zoom, closer or farther, or new words, no "frame_edit".';

/**
 * A change ffmpeg makes on the clip itself (video edit types "text", "mute", "trim", "crop"): offered
 * only when it is the closest kind of change. Words written by the edit model came out misspelt
 * ("AK Khushboo" as "AKKhubu", Dec 2026); ffmpeg writes them exactly, and removing the sound,
 * cutting or reshaping costs nothing.
 */
const LOCAL_NOTE = (kind: LocalEditRoute, clip: PreviousVideo) =>
  '\n- "local": ' +
  {
    text: 'the user ONLY wants words written on that clip (a title, a name, a caption, a brand name) and nothing else changed: they are written on it exactly, without AI. Add "local_edit": {"text": "<the words exactly as the user gave them, at most 60 characters>", "position": "top", "center" or "bottom" (bottom unless they say)}. Words in Hindi (Devanagari) script are an "edit" instead.',
    mute: 'the user ONLY wants the sound taken out of that clip (no voice, no music) and nothing else changed. Add "local_edit": {}.',
    trim: `the user ONLY wants that clip shorter (it is ${clip.seconds} seconds; the start is kept) and nothing else changed. Add "local_edit": {"seconds": <the length they want, fewer than ${clip.seconds}>}.`,
    crop: `the user ONLY wants that clip in another shape (it is ${clip.aspectRatio}) and nothing else changed: it is cut to that shape around its centre. Add "local_edit": {"aspect_ratio": "1:1", "9:16" or "16:9"}.`,
  }[kind] +
  ' Then "prompt" is the change as a short instruction ending with "Keep everything else exactly the same.", and "reply" says in one short line what was done. When they ask for anything more than that, it is not "local".';

/**
 * A photo sent right after Leo's clip, when the closest kind of change is "a face or person from a
 * photo": until Dec 2026 the photo always became the first frame of a new clip, so "is face ko
 * ladki ki jagah lagao" gave a clip that opened on the user's photo, then a stranger in the stadium.
 */
/**
 * Keeps the new face in view and unchanged: the video model only gets it in the first (and last) frame
 * and drifted to another face in between (Dec 2026 test). Said in the prompt of every face clip.
 */
export const SAME_FACE = 'Same person, same face, hair and clothes as in the first frame; the face stays clearly visible in the frame.';

// A person (or a character that has a face) in the clip: the "redo" prompt then keeps the face
const HAS_PERSON =
  /\b(?:man|men|woman|women|boy|boys|girl|girls|person|people|child|children|kid|kids|baby|guy|lady|he|she|his|her|him|they|character|characters|actor|father|mother|grandfather|grandmother|aadmi|ladka|ladki|aurat|bacha|bachcha|bachche|bache)\b/i;

/** The "redo" prompt with SAME_FACE at the end when a person is in it and the planner left it out. */
export function withSameFace(prompt: string): string {
  return HAS_PERSON.test(prompt) && !prompt.includes(SAME_FACE) ? `${prompt.trim()} ${SAME_FACE}` : prompt;
}

export const FACE_HOLD =
  "The main person's face stays clearly visible and turned towards the camera, with little head turning, and stays exactly the same face from the first to the last second.";

const FACE_NOTE = (clip: PreviousVideo) =>
  `\n\nLeo's latest video in this chat${clip.shows ? ` shows: "${clip.shows.replace(/\s+/g, ' ').slice(0, 1200)}"` : ''}. The user may want the face or the person in the attached picture put into THAT video, in place of someone in it ("is face ko video wali ladki ki jagah lagao", "put my face on the man in the video"). Add "previous" to the JSON: "face" or "new".` +
  '\n- "face": they want that same video with the face or person from the picture. Then ignore the rule above about starting from the picture: Leo first puts the face into the first and the last frame of that video, and the clip starts from the first and ends on the last, so it moves as that video did. "prompt" describes the scene of that video again (the same people, place, action, camera and sound), with the changed person looking like the person in the picture; never mention a photo, picture or reference. End "prompt" with one sentence that keeps that person\'s face steady, naming them, e.g. "The vendor\'s face stays clearly visible and turned towards the camera, with little head turning, and stays exactly the same face from the first to the last second." Add "frame_edit": one English instruction for an image editor that gets a frame of that video (the first, then the last) and then the user\'s picture, naming which person to change and keeping everything else the same, e.g. "Replace the face of the cheering girl in the first image with the face of the man in the second image: same face shape, eyes, skin tone, hair, beard and glasses. Keep the pose, clothes, crowd, background, lighting and framing of the first image exactly the same." "reply" says the face was put into the video.' +
  '\n- "new": anything else, e.g. a new video of the person in the picture: plan it as usual.';

/** The kind of change pgvector matched: a hint for the planner, never more than the user's words. */
const EDIT_TYPE_NOTE = (type: MatchedVideoEditType) =>
  `\n\nLeo's catalog reads this follow-up as the change "${type.name}". Use it only as a hint; the user's own words always win.`;

/** The image editor's instruction when the planner gave none (it could not be asked). */
export const FACE_FRAME_INSTRUCTION =
  'Replace the face of the main person in the first image with the face of the person in the second image: same face shape, eyes, nose, skin tone, hair and beard. Keep the pose, expression, clothes, body, background, lighting and framing of the first image exactly the same.';

/** The model id a change made with ffmpeg is logged under (no AI model, nothing paid). */
export const LOCAL_EDIT_MODEL_ID = 'local/ffmpeg';
/** What a clip changed with ffmpeg is delivered as: the same path as a generated clip, at no cost. */
export const LOCAL_EDIT_MODEL: VideoModel = {
  id: LOCAL_EDIT_MODEL_ID,
  name: 'ffmpeg (no AI model)',
  bestFor: 'changes made on the clip itself: words on it, no sound, shorter, another shape',
  resolution: '720p',
  usdPerSecond: 0,
  durations: [],
  aspectRatios: [...VIDEO_ASPECT_RATIOS],
  seconds: 5,
  audio: true,
  audioParam: false,
  acceptsImage: false,
  ratings: { realism: 0, motion: 0, cinematic: 0, animation: 0, detail: 0, adherence: 0, audio: 0 },
};

// Without a planner, a face or ffmpeg change needs a close match (the planner normally confirms it)
const RULES_EDIT_MIN_SIMILARITY = 0.45;

// Words in double quotes ("AK Khushboo likh do" written as "AK Khushboo")
const QUOTED = /["“]([^"“”]{1,60})["”]/;

/** The shape named in the words, if any (guessVideoAspect falls back to wide; this doesn't). */
function shapeInText(text: string): VideoAspectRatio | undefined {
  if (/\b(9:16|vertical|reels?|portrait|story|stories|shorts?|status)\b/i.test(text)) return '9:16';
  if (/\b(1:1|square|chaukor)\b/i.test(text)) return '1:1';
  if (/\b(16:9|wide|widescreen|landscape|horizontal)\b/i.test(text)) return '16:9';
  return undefined;
}

/**
 * The ffmpeg change from the planner's "local_edit" (or, without a planner, the words): undefined
 * when it can't be made as asked (no words, Hindi script, not shorter, the same shape), so the change
 * goes to the edit model instead.
 */
export function localEditFrom(kind: LocalEditRoute, raw: unknown, text: string, clip: Pick<PreviousVideo, 'seconds' | 'aspectRatio'>): LocalVideoEdit | undefined {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  switch (kind) {
    case 'mute':
      return { kind: 'mute' };
    case 'text': {
      const words = (typeof r.text === 'string' && r.text.trim() ? r.text : (QUOTED.exec(text)?.[1] ?? '')).trim();
      if (!canWriteText(words)) return undefined;
      return { kind: 'text', text: words, position: r.position === 'top' || r.position === 'center' ? r.position : 'bottom' };
    }
    case 'trim': {
      const said = Number(r.seconds);
      const seconds = Number.isFinite(said) && said > 0 ? Math.round(said) : guessVideoSeconds(text);
      return seconds && seconds >= 1 && seconds < clip.seconds ? { kind: 'trim', seconds } : undefined;
    }
    case 'crop': {
      const shape = VIDEO_ASPECT_RATIOS.find((a) => a === r.aspect_ratio) ?? shapeInText(text);
      return shape && shape !== clip.aspectRatio ? { kind: 'crop', aspectRatio: shape } : undefined;
    }
  }
}

/** What an ffmpeg change did, in English: kept with the clip as what it shows, and in the log. */
export function describeLocalEdit(edit: LocalVideoEdit): string {
  switch (edit.kind) {
    case 'text':
      return `Written on the clip (${edit.position}): "${edit.text}".`;
    case 'mute':
      return 'The sound was removed.';
    case 'trim':
      return `Cut to its first ${edit.seconds} seconds.`;
    case 'crop':
      return `Cut to the ${edit.aspectRatio} shape around its centre.`;
  }
}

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
    // Kinds of clip and each model's score for them (pgvector); absent in tests
    @Optional() private readonly promptTypes?: VideoPromptTypeService,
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
      // A face put into Leo's clip goes in its first and last frames (see callModel)
      lastFrame: !!plan.faceSwap,
      aspectRatio: plan.aspectRatio,
      requirements: plan.requirements ?? requirementsFromText(plan.prompt, plan.audio),
      typeScores: plan.typeScores,
      typeName: plan.promptType ? `${plan.promptType.name} ${plan.promptType.similarity}` : undefined,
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

  /** The kind of clip (pgvector) and the scores, or null (prompt types off, nothing close, an outage). */
  private async matchPromptType(text: string, fromImage: boolean, requestId: string, previous?: PreviousVideo): Promise<VideoPromptTypeMatch | null> {
    if (!this.promptTypes) return null;
    // "part 2", "isko lamba karo": what the clip showed tells the kind better than the words
    const input = previous?.shows ? `${text}\n${previous.shows}` : text;
    return this.promptTypes.match(input, { fromImage }, requestId).catch(() => null);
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
    // Leo's latest clip, when this message may be about it: it can be changed or continued
    previousVideo?: PreviousVideo,
  ): Promise<VideoPlan> {
    const gif = !!options.gif;
    const previous = gif || fromImage ? undefined : previousVideo;
    // A photo sent right after Leo's clip may be a face to put into it (video edit type "face")
    const faceSource = fromImage && !gif && previousVideo?.data ? previousVideo : undefined;
    const editModel = previous && editVideoModel(tier, previous.seconds);
    const uses: PreviousUse[] = [...(editModel ? (['edit'] as const) : []), ...(previous?.lastFrame ? (['continue'] as const) : []), ...(previous?.data ? (['redo'] as const) : [])];
    // Said in this message, else earlier in the chat ("10 second ka video" … "isme fireworks bhi daalo")
    const said = guessVideoSeconds(text) ?? secondsFromContext(context);
    const seconds = Math.min(said ?? (gif ? GIF_SECONDS : 5), gif ? MAX_GIF_SECONDS : Infinity, maxVideoSeconds(tier));
    // Sound unless the user wants none. Their own words ("without voice", "with music") win over the
    // panel's choice, which is sent with every panel request whether or not they touched it
    const saidSound = soundInText(text);
    const audio = !gif && (saidSound ?? options.audio ?? true);
    const fallbackRequirements = requirementsFromText(text, audio);
    if (options.style) fallbackRequirements.style = options.style === 'vintage' ? 'cinematic' : options.style;
    if (options.camera && options.camera !== 'auto') fallbackRequirements.camera = options.camera;
    const fallback: VideoPlan = {
      aspectRatio: options.aspectRatio ?? guessVideoAspect(text),
      seconds,
      audio,
      prompt: fallbackVideoPrompt(text.trim(), fallbackRequirements),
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
    if (!fromImage && !previous && !context?.trim() && lacksVideoSubject(text)) return { ...fallback, prompt: '', ask: true, reply: askSubjectReply(text, gif) };
    // Which kind of clip this is, and so which model scores best for it (pgvector); after Leo's clip,
    // also which kind of change it asks for (video edit types), at the same time
    const [typeMatch, editMatch] = await Promise.all([
      this.matchPromptType(text, fromImage, requestId, previous),
      previous || faceSource ? this.matchEditType(text, requestId) : Promise.resolve(null),
    ]);
    const typed: Pick<VideoPlan, 'promptType' | 'typeScores'> = typeMatch?.types[0]
      ? { promptType: typeMatch.types[0], typeScores: Object.fromEntries(typeMatch.models.map((m) => [m.modelId, m.score])) }
      : {};
    Object.assign(fallback, typed);
    // The ways a change can go besides the edit model, offered to the planner only when they are the
    // closest kind of change: the face from the photo, or a change ffmpeg makes on the clip itself
    const editRoute = editMatch?.type.route;
    const faceOffer = !!faceSource && !!image && editRoute === 'face';
    const localOffer = previous?.data && editRoute && isLocalEditRoute(editRoute) && (await this.canEditLocally(editRoute)) ? editRoute : undefined;
    const editTag = editMatch && (previous || faceOffer) ? ` [edit type: ${editMatch.type.name} ${editMatch.type.similarity}]` : '';
    // Without a planner: the words, and a face or ffmpeg change only when the match is close
    const strongEdit = (editMatch?.type.similarity ?? 0) >= RULES_EDIT_MIN_SIMILARITY;
    const ruleUse = () => (faceOffer && strongEdit ? 'face' : localOffer && strongEdit ? 'local' : previousVideoUse(text));
    // What to do with the previous clip: the planner's word, or (`byRules`) the message's own words
    const finish = (planned: VideoPlan, said: unknown, byRules = false, extra: { local?: unknown; frame?: unknown } = {}): VideoPlan => {
      const plan: VideoPlan = editTag ? { ...planned, editType: editMatch!.type } : planned;
      let use = said;
      if (!plan.blocked && !plan.ask) {
        if (faceOffer && use === 'face') return this.facePlan(plan, faceSource, tier, byRules, extra.frame, editTag);
        if (localOffer && use === 'local') {
          const edit = localEditFrom(localOffer, extra.local, text, previous!);
          if (edit) return this.localPlan(plan, edit, previous!, editTag);
          // Not possible as asked (Hindi words, not shorter, the same shape): the edit model makes it
          use = uses.includes('edit') ? 'edit' : byRules ? previousVideoUse(text) : undefined;
        }
        // Without a planner: a close-up, zoom, angle or new spoken words can't be an edit
        if (byRules && (use === 'edit' || use === undefined) && uses.includes('redo') && asksReshoot(text)) use = 'redo';
      }
      const used = !plan.blocked && !plan.ask && previous ? uses.find((u) => u === use) : undefined;
      if (!previous || !used) return this.applyRouting(plan, tier, fromImage);
      // It looks like the clip it comes from, whatever shape the panel says
      const same: VideoPlan = { ...plan, previous: used, aspectRatio: previous.aspectRatio };
      if (used === 'continue') {
        if (byRules) same.prompt = `The scene goes on from this frame. ${text.trim()}. ${previous.shows ?? ''}`.trim().slice(0, 1200);
        return this.applyRouting(same, tier, true);
      }
      if (used === 'redo') return this.redoPlan(same, previous, tier, byRules ? text : undefined, extra.frame, written, editTag);
      if (byRules) same.prompt = `${text.trim().replace(/[.\s]+$/, '')}. Keep everything else exactly the same.`;
      return {
        ...same,
        sourceUrl: previous.url,
        seconds: previous.seconds,
        askedSeconds: undefined,
        // Nothing said about sound: as the clip was
        audio: (saidSound ?? options.audio ?? previous.hasAudio) && plan.audio,
        modelId: editModel!.id,
        routeReason: `edit of the previous clip at ${editModel!.resolution}${editTag}`,
      };
    };
    if (!this.client.isConfigured()) return finish(fallback, ruleUse(), true);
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
              (faceOffer ? FACE_NOTE(faceSource) : '') +
              (gif ? GIF_NOTE : '') +
              (options.aspectRatio ? `\n\nThe user chose the shape ${options.aspectRatio}: use exactly that.` : '') +
              (options.style ? `\n\nThe user chose the visual style "${options.style}": make sure the prompt uses this aesthetic.` : '') +
              (options.camera && options.camera !== 'auto' ? `\n\nThe user chose camera movement "${options.camera}": direct the virtual camera using ${options.camera}.` : '') +
              (options.audio !== undefined && saidSound === undefined
                ? `\n\nThe audio setting is ${options.audio ? '"with sound": "audio" is true unless the message itself asks for a clip without sound' : '"silent": "audio" is false'}.`
                : '') +
              (audio ? SPEECH_NOTE(spokenLanguage(text)) : '') +
              (typed.promptType ? TYPE_NOTE(typed.promptType) : '') +
              (context ? CONTEXT_NOTE(context) : '') +
              (uses.length || localOffer ? PREVIOUS_VIDEO_NOTE(uses, localOffer ? { kind: localOffer, clip: previous! } : undefined, previous?.shows) : '') +
              (editTag ? EDIT_TYPE_NOTE(editMatch!.type) : ''),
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
      // A question stays a question: never "Here's your video!" when no clip is made
      const askFallback = previous ? askChangeReply(text) : askSubjectReply(text, gif);
      const plannerReply = inUserLanguage(text, typeof json.reply === 'string' ? json.reply.trim().slice(0, 300) : '', ask ? askFallback : fallback.reply);
      if (ask) this.logger.log(`[${requestId}] Video planner asked instead of making a clip: ${String(json.reply).slice(0, 200)}`);
      // A clip's reply never states a length: it may come out shorter, and the length note says so.
      // A blocked request always gets the fixed refusal: the planner once blocked a clip and still
      // wrote "Ye raha aapka … video!", with no video (26 Dec 2026)
      const reply = json.blocked === true ? blockedVideoReply(text) : ask ? plannerReply : replyWithoutLength(plannerReply, fallback.reply);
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
        ...typed,
      };
      if (written) plan.askedSeconds = written;
      plan.requirements = parseRequirements(json.requirements, text, plan.audio);
      // Only a model this user may use; otherwise the best default for the clip
      const chosen = affordableVideoModels(tier, plan.seconds, fromImage).find((m) => m.id === json.model);
      plan.modelId = chosen?.id ?? this.modelsToTry(plan, tier, fromImage)[0]?.id;
      return finish(plan, json.previous, false, { local: json.local_edit, frame: json.frame_edit });
    } catch (err) {
      this.logger.warn(`[${requestId}] Video planner failed (${(err as Error).message}); using word rules`);
      return finish({ ...fallback, plannerError: (err as Error).message.slice(0, 500) }, ruleUse(), true);
    }
  }

  /** The kind of change asked for in Leo's clip (pgvector), or null (edit types off, nothing close, an outage). */
  private async matchEditType(text: string, requestId: string): Promise<VideoEditTypeMatch | null> {
    if (typeof this.promptTypes?.matchEdit !== 'function') return null;
    try {
      return await this.promptTypes.matchEdit(text, requestId);
    } catch {
      // As before edit types: the planner decides between the edit model and a new clip
      return null;
    }
  }

  /** Whether ffmpeg can make this change here (words need its drawtext filter and a font). */
  private async canEditLocally(route: LocalEditRoute): Promise<boolean> {
    if (!ffmpegPath()) return false;
    return route === 'text' ? await canDrawText() : true;
  }

  /**
   * The face from the user's photo in Leo's clip: a new clip of the same scene, made from the clip's
   * first frame with that face put in (the image model does that first, see AiService), so it opens
   * on the scene, not on the photo. Routed like a clip from a picture (models that take real people).
   */
  private facePlan(plan: VideoPlan, clip: PreviousVideo | undefined, tier: UserTier, byRules: boolean, frame: unknown, tag: string): VideoPlan {
    const instruction = typeof frame === 'string' && frame.trim() ? frame.trim().slice(0, 1000) : FACE_FRAME_INSTRUCTION;
    const routed = this.applyRouting(
      {
        ...plan,
        previous: undefined,
        faceSwap: { instruction },
        usePicture: true,
        aspectRatio: clip?.aspectRatio ?? plan.aspectRatio,
        seconds: Math.min(clip?.seconds ?? plan.seconds, maxVideoSeconds(tier)),
        askedSeconds: undefined,
        // Without a planner the words are only the change: the scene is what the clip showed
        prompt: byRules && clip?.shows ? `${clip.shows.slice(0, 3000)} ${FACE_HOLD}` : plan.prompt,
      },
      tier,
      true,
    );
    return { ...routed, routeReason: `${routed.routeReason ?? 'new clip'} | face from the photo put into the previous clip's first and last frames${tag}` };
  }

  /**
   * "Wahi shot dobara": a new clip of the same scene that starts from the first frame of Leo's clip
   * (AiService reads it; only that frame, never the last one too, which kept the face clip still),
   * so the people, clothes and place stay. Veo first: it lip-syncs new words best. Another angle
   * first redraws that frame (`angleFrame`). `rulesText`: no planner, the message's own words.
   */
  private redoPlan(plan: VideoPlan, clip: PreviousVideo, tier: UserTier, rulesText: string | undefined, frame: unknown, written: number | undefined, tag: string): VideoPlan {
    const instruction = !rulesText && typeof frame === 'string' && frame.trim() ? frame.trim().slice(0, 1000) : undefined;
    // Without a planner the words are only the change: the scene is what the clip showed
    const prompt = rulesText ? `${(clip.shows ?? '').slice(0, 2000)} Now: ${rulesText.trim().replace(/[.\s]+$/, '')}.`.trim() : plan.prompt;
    const routed = this.applyRouting(
      {
        ...plan,
        previous: 'redo',
        usePicture: true,
        aspectRatio: clip.aspectRatio,
        // The clip's own length, unless this message gives one
        seconds: written ? plan.seconds : Math.min(clip.seconds, maxVideoSeconds(tier)),
        askedSeconds: undefined,
        prompt: withSameFace(prompt).slice(0, 3000),
        ...(instruction ? { angleFrame: { instruction } } : {}),
      },
      tier,
      true,
    );
    const veo = VIDEO_MODELS.veoLite;
    const veoFits = (veo.aspectRatios as string[]).includes(routed.aspectRatio) && affordableVideoModels(tier, routed.seconds, true, routed.audio).some((m) => m.id === veo.id);
    const reason = `the previous clip's first frame${instruction ? ' redrawn from another angle' : ''}, made again${veoFits ? ' with Veo' : ''}${tag}`;
    return {
      ...routed,
      ...(veoFits ? { modelId: veo.id, ...(routed.route ? { route: [veo.id, ...routed.route.filter((id) => id !== veo.id)] } : {}) } : {}),
      routeReason: `${routed.routeReason ?? 'new clip'} | ${reason}`,
    };
  }

  /** A change ffmpeg makes on Leo's clip: nothing is generated, so no model and no cost. */
  private localPlan(plan: VideoPlan, edit: LocalVideoEdit, clip: PreviousVideo, tag: string): VideoPlan {
    return {
      ...plan,
      previous: undefined,
      localEdit: edit,
      aspectRatio: edit.kind === 'crop' ? edit.aspectRatio : clip.aspectRatio,
      seconds: edit.kind === 'trim' ? edit.seconds : clip.seconds,
      askedSeconds: undefined,
      audio: edit.kind !== 'mute' && clip.hasAudio,
      prompt: describeLocalEdit(edit),
      plannerModelId: plan.modelId,
      modelId: LOCAL_EDIT_MODEL_ID,
      route: undefined,
      routeReason: `${edit.kind} with ffmpeg, no AI model${tag}`,
      routingMode: 'legacy',
    };
  }

  /**
   * The planner's model first, then a backup: the model with sound when sound was asked for,
   * otherwise the fastest one (all within the plan's budget).
   */
  modelsToTry(plan: VideoPlan, tier: UserTier, fromImage = false): VideoModel[] {
    // Made with ffmpeg on the clip itself: no video model
    if (plan.localEdit) return [];
    // A change to an existing clip: only edit models take a video. Gemini Omni, then Grok as the
    // backup when VIDEO_EDIT_GROK_BACKUP=true; never a normal model, which would make a new clip
    // out of "make the shirt red"
    if (plan.previous === 'edit') return editVideoModels(tier, plan.seconds);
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
    // A face put into Leo's clip: models that take it as the last frame too go first
    const byFrame = plan.faceSwap ? [...byLength.filter((m) => m.lastFrame), ...byLength.filter((m) => !m.lastFrame)] : byLength;
    return byFrame.slice(0, MAX_ATTEMPTS);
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
        return {
          ...video,
          ...(await this.checkSound(video.data, plan, model)),
          model,
          seconds,
          latencyMs: Date.now() - startedAt,
          fallbackCount: i,
          ...(failures.length ? { failures } : {}),
        };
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

  /** Makes an ffmpeg change (plan.localEdit) on Leo's clip: no model is called and nothing is paid. */
  async editLocally(plan: VideoPlan, clip: Buffer): Promise<GeneratedVideo> {
    const startedAt = Date.now();
    if (!plan.localEdit) throw new VideoFailedError('Could not change the video right now. Please try again.', 'no ffmpeg change in the plan');
    try {
      const data = await applyLocalEdit(clip, plan.localEdit);
      const made = (await clipInfo(data)).seconds;
      return {
        data,
        mediaType: 'video/mp4',
        model: LOCAL_EDIT_MODEL,
        seconds: made ? Math.round(made) : plan.seconds,
        costUsd: 0,
        latencyMs: Date.now() - startedAt,
        fallbackCount: 0,
      };
    } catch (err) {
      throw new VideoFailedError('Could not change the video right now. Please try again.', `ffmpeg ${plan.localEdit.kind}: ${(err as Error).message}`.slice(0, 300));
    }
  }

  /**
   * Checks the finished file against the sound that was wanted. Missing sound is reported, not made
   * again: a second clip would be paid for too. A model that always adds sound (the edit model) gets
   * it removed when the clip should be silent.
   */
  private async checkSound(data: Buffer, plan: VideoPlan, model: VideoModel): Promise<{ data?: Buffer; missingSound?: boolean }> {
    if (plan.audio) {
      // Only when ffmpeg could read the clip and found no sound track
      if ((await clipInfo(data)).hasAudio !== false) return {};
      this.logger.warn(`${model.id} returned a clip without a sound track although sound was asked for`);
      return { missingSound: true };
    }
    if (!model.audio || model.audioParam) return {};
    try {
      return { data: await removeAudio(data) };
    } catch (err) {
      this.logger.warn(`Could not remove the sound from a ${model.id} clip: ${(err as Error).message}`);
      return {};
    }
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
    const base =
      plan.previous === 'edit'
        ? // OpenRouter "Editing and Extending Videos": task "edit" with the clip as the one video_url
          // reference. Gemini Omni needs the duration; the shape is the clip's own, so it is not sent.
          // Grok (the backup) takes neither duration nor resolution: it keeps the clip's own
          {
            model: model.id,
            task: 'edit',
            ...(model.id === VIDEO_EDIT_BACKUP_MODEL.id ? {} : { duration: seconds, resolution: model.resolution }),
            input_references: [{ type: 'video_url', video_url: { url: plan.sourceUrl } }],
          }
        : {
            model: model.id,
            duration: seconds,
            resolution: model.resolution,
            aspect_ratio: closestVideoAspect(model, plan.aspectRatio),
            ...(image && model.acceptsImage
              ? {
                  frame_images: [
                    { type: 'image_url', image_url: { url: image }, frame_type: 'first_frame' },
                    // A face put into Leo's clip: the clip's own last frame with that face ends it, so
                    // the face can't drift over the seconds (Veo kept it only at the start) and the
                    // person still moves as in the clip (the same frame at both ends kept the loco
                    // pilot standing on the step for all 4 seconds, Dec 2026)
                    ...(plan.faceSwap?.lastFrame && model.lastFrame ? [{ type: 'image_url', image_url: { url: plan.faceSwap.lastFrame }, frame_type: 'last_frame' }] : []),
                  ],
                }
              : {}),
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
