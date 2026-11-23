import { HttpException, HttpStatus, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from '../llm/openrouter.settings.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import { BILLING_HINT, isBillingError } from '../llm/billing.js';
import type { UserTier } from '../llm/llm.types.js';
import {
  affordableVideoModels,
  closestDuration,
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
import { guessVideoAspect, guessVideoSeconds, lacksVideoSubject, secondsFromContext, wantsSound } from './video-intent.js';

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
}

/** Choices the user made in the "Create video" panel; they win over the planner's guesses. */
export interface VideoOptions {
  aspectRatio?: VideoAspectRatio;
  // The clip becomes a looping GIF: short, silent, one smooth motion
  gif?: boolean;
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

/** The clip came out shorter than asked: the plan's limit, the model with sound (8 seconds at most), or the backup model. */
export function lengthNote(userText: string, asked: number, made: number, limit: number, audio = false): string {
  if (made >= limit) {
    return pickLanguage(
      userText,
      `(You asked for ${asked} seconds; one video can be up to ${limit} seconds right now, so this one is ${made} seconds.)`,
      `(Aapne ${asked} second maange the; abhi ek video max ${limit} second ka ban sakta hai, isliye ye ${made} second ka hai.)`,
      `(आपने ${asked} सेकंड माँगे थे; अभी एक वीडियो ज़्यादा से ज़्यादा ${limit} सेकंड का बन सकता है, इसलिए यह ${made} सेकंड का है।)`,
    );
  }
  if (!audio) {
    return pickLanguage(
      userText,
      `(You asked for ${asked} seconds; this time it came out ${made} seconds long.)`,
      `(Aapne ${asked} second maange the; is baar ye ${made} second ka bana hai.)`,
      `(आपने ${asked} सेकंड माँगे थे; इस बार यह ${made} सेकंड का बना है।)`,
    );
  }
  return pickLanguage(
    userText,
    `(You asked for ${asked} seconds; this one is ${made} seconds, the most the model that adds sound can make.)`,
    `(Aapne ${asked} second maange the; ye ${made} second ka hai, awaaz wala model itna hi lamba bana sakta hai.)`,
    `(आपने ${asked} सेकंड माँगे थे; यह ${made} सेकंड का है, आवाज़ वाला मॉडल इतना ही लंबा बना सकता है।)`,
  );
}

const PLANNER_GUIDE = `You plan a short video clip for an AI video generator. Read the user's request (English, Hindi or Hinglish) and reply with JSON only:
{"aspect_ratio": "16:9|9:16|1:1", "seconds": 5, "audio": false, "model": "<id from the list>", "prompt": "...", "reply": "...", "note": "", "ask": false, "blocked": false}

- aspect_ratio: the shape the user asked for; otherwise 9:16 for reels, shorts, stories, status and phone videos; 1:1 for square posts; else 16:9.
- seconds: the length the user asked for, in this message or earlier in the conversation; otherwise 5.
- audio: true only when the user wants sound: someone speaking or singing, dialogue, music, sound effects or ambient noise.
- prompt: a detailed English prompt for the generator, 40 to 100 words: the subject, what moves and how (the action developing from start to end, not one motion repeated), the camera, the setting, lighting, mood and style (realistic, cinematic, anime, 3D cartoon). Keep every detail the user gave. Words someone must say go in double quotes, copied exactly (keep their language). Negative constraints: when the user says NOT to show something ("nature mat dikhao", "no text", "avoid cartoons", "don't include people", "yee sab nhi dikhana"), you MUST strictly omit and exclude those elements from the prompt. Never put in things the user explicitly asked to leave out. Speech: when the user wants a narration, voiceover, news anchor, dialogue or someone speaking, write the actual lines to be spoken in double quotes, in the language the user wants (Hindi in Devanagari, e.g. "नमस्कार, भारत टाइम्स में आपका स्वागत है"), taken from the narration or script they gave (here or earlier in the conversation), shortened to fit the clip (about 2 to 3 words per second), and say who speaks, in which language and in what tone ("a warm, emotional female voice narrates in Hindi: ..."). Never leave speech as just "someone speaking in Hindi".
  Keep it focused: video models get confused by crowded prompts. One main subject, one clear main action that develops from start to end, and one camera move (or two blended smoothly). When the user lists many separate effects or elements, keep the one or two that matter most to them and describe those well, instead of listing everything.
  The generator makes ONE continuous shot, no scene cuts. Make it lively: the camera moves (slow push-in, pull-out, orbit around the subject, tracking, crane or drone rise), and when the user asks for different angles, zoom in / zoom out, cinematic or dynamic shots, combine those camera moves within the one shot so the view keeps changing. Say "static camera" only when the user asks for a still camera. A dance shows varied moves, not the same step repeated.
- use_picture: only matters when a picture is attached: true when the clip should start from that picture (bring it to life, a drone shot of that building); false when the picture is a storyboard, collage, comic strip, floor plan, sketch or reference sheet and the user wants a video of what it describes. Otherwise true.
- reply: one short friendly sentence to the user, in the same language and script they wrote in (Hinglish stays Hinglish in Latin letters; a Hinglish request never gets an English reply), naming only the subject, e.g. "Here's your video of the kitten playing!" or "Ye raha aapka Diwali video!". The clip doesn't exist yet: never claim text on screen, a song or music, several angles or scenes, a famous style or anything else you can't be sure it will show. No questions.
- note: usually "". When the user asks for something a single clip can't do, one or two short sentences in their language saying what you did instead: several scenes, cuts, transitions or editing (one continuous shot with a moving camera instead); a specific real song, singer or film music (real songs can't be used; generic music or sound instead, or none); part two or continuing the exact previous clip (a new clip of the same scene, the exact clip can't be continued); exact text or a logo on screen (it may not come out accurate); the attached picture being drawn, sketched or built up piece by piece (the clip starts from the finished picture, so it brings that picture to life with motion instead). Never mention the length; the app handles that.
- "reply" and "note" are shown to the user word for word: talk to them, never about "the user", the request or the prompt.
- ask: true when neither the message nor the conversation says what the video should show (e.g. just "video banao", "make a video", or asking general video capability). Then "prompt" is "" and "reply" asks, in the user's language, what the video should show, with one or two short example ideas.
- blocked: true only for sexual content or nudity, anything sexual involving someone who may be a minor, realistic videos meant to deceive about a real person, graphic gore, or hate symbols. Then "prompt" is "" and "reply" politely says you can't create that, in the user's language.
- model: the id of the video model below that will make the best clip for THIS request: match its "best for" to what the clip needs most (sound or speech → a model with sound; anime or cartoon → an animation model; cinematic product or travel shots → a cinematic model). For a simple everyday clip, prefer the faster and cheaper one. For a detailed, artistic or cinematic request (an invitation, an ad, a product or travel shot, many details described), choose the best quality in the list for what it needs, not the cheapest.`;

const modelList = (models: VideoModel[], seconds: number) =>
  '\n\nVideo models available for this user (id: best for; price for this clip; time):\n' +
  models.map((m) => `- ${m.id}: ${m.bestFor}; ~$${videoCostUsd(m, seconds).toFixed(2)}; ~${m.seconds}s`).join('\n');

const IMAGE_NOTE =
  '\n\nThe user\'s picture is attached: look at it carefully. Unless "use_picture" is false, the clip starts from it: describe exactly what it shows (the building, people, objects, colours, materials, signs and their text, surroundings) and the motion and camera that bring THAT picture to life, adding only what the user asks for. Never describe a different scene or replace what is in the picture.';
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

  constructor(
    private readonly client: OpenRouterClient,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
  ) {}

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
    const audio = !gif && wantsSound(text);
    const fallback: VideoPlan = {
      aspectRatio: options.aspectRatio ?? guessVideoAspect(text),
      seconds,
      audio,
      prompt: text.trim(),
      reply: defaultReply(text, gif),
      blocked: false,
      method: 'rules',
    };
    // A GIF is short on purpose: no note about its length
    const written = gif ? undefined : guessVideoSeconds(text);
    if (written) fallback.askedSeconds = written;
    fallback.modelId = this.modelsToTry(fallback, tier, fromImage)[0]?.id;
    // "video banao" with nothing in the chat to go on: ask what to show instead of inventing a scene
    if (!fromImage && !context?.trim() && lacksVideoSubject(text)) return { ...fallback, prompt: '', ask: true, reply: askSubjectReply(text, gif) };
    if (!this.client.isConfigured()) return fallback;
    const choices = affordableVideoModels(tier, seconds, fromImage);
    try {
      const askPlanner = (withPicture: boolean) =>
        this.client.complete({
        requestId: `${requestId}:video-plan`,
        model: mediaPlannerModel(this.routingConfig, process.env.VIDEO_PLANNER_MODEL || process.env.IMAGE_PLANNER_MODEL),
        maxTokens: 800,
        temperature: 0.3,
        jsonMode: true,
        timeoutMs: withPicture ? 25_000 : 15_000,
        messages: [
          {
            role: 'system',
            content:
              PLANNER_GUIDE +
              modelList(choices, seconds) +
              (fromImage ? IMAGE_NOTE : '') +
              (gif ? GIF_NOTE : '') +
              (options.aspectRatio ? `\n\nThe user chose the shape ${options.aspectRatio}: use exactly that.` : '') +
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
      // Seeing the picture is best; if that call fails, plan from the words alone
      const res = image
        ? await askPlanner(true).catch((err: Error) => {
            this.logger.warn(`[${requestId}] Video planner could not look at the picture (${err.message}); planning from the words`);
            return askPlanner(false);
          })
        : await askPlanner(false);
      const json = JSON.parse(res.content.slice(res.content.indexOf('{'), res.content.lastIndexOf('}') + 1));
      const asked = Number(json.seconds);
      // A length the user wrote ("10 second", here or earlier in the chat) is used as is; the
      // planner only fills in when they gave none in words (e.g. "same one but longer"), otherwise 5
      const wanted = said ?? (Number.isFinite(asked) && asked >= 1 ? Math.round(asked) : undefined);
      const ask = json.ask === true && !fromImage && typeof json.reply === 'string' && !!json.reply.trim();
      // Shown to the user as is: the same language and no-meta checks as the reply
      const note = typeof json.note === 'string' ? inUserLanguage(text, json.note.trim().slice(0, 400), '') : '';
      const plan: VideoPlan = {
        aspectRatio: options.aspectRatio ?? VIDEO_ASPECT_RATIOS.find((r) => r === json.aspect_ratio) ?? fallback.aspectRatio,
        seconds: wanted ? Math.min(wanted, gif ? MAX_GIF_SECONDS : Infinity, maxVideoSeconds(tier)) : seconds,
        audio: !gif && (json.audio === true || audio),
        prompt: typeof json.prompt === 'string' && json.prompt.trim() ? json.prompt.trim().slice(0, 3000) : fallback.prompt,
        reply: inUserLanguage(text, typeof json.reply === 'string' ? json.reply.trim().slice(0, 300) : '', fallback.reply),
        blocked: json.blocked === true,
        ...(ask ? { ask: true } : {}),
        ...(fromImage && json.use_picture === false ? { usePicture: false } : {}),
        ...(note ? { note } : {}),
        method: 'llm',
      };
      if (written) plan.askedSeconds = written;
      // Only a model this user may use; otherwise the best default for the clip
      const chosen = affordableVideoModels(tier, plan.seconds, fromImage).find((m) => m.id === json.model);
      plan.modelId = chosen?.id ?? this.modelsToTry(plan, tier, fromImage)[0]?.id;
      return plan;
    } catch (err) {
      this.logger.warn(`[${requestId}] Video planner failed (${(err as Error).message}); using word rules`);
      return fallback;
    }
  }

  /**
   * The planner's model first, then a backup: the model with sound when sound was asked for,
   * otherwise the fastest one (all within the plan's budget).
   */
  modelsToTry(plan: VideoPlan, tier: UserTier, fromImage = false): VideoModel[] {
    const affordable = affordableVideoModels(tier, plan.seconds, fromImage);
    const preferred: VideoModel[] = plan.audio ? [VIDEO_MODELS.veoLite, VIDEO_MODELS.grokLite] : [VIDEO_MODELS.grokLite, VIDEO_MODELS.veoLite];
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
  async generate(plan: VideoPlan, tier: UserTier, image?: string, onStatus?: (status: string) => void): Promise<GeneratedVideo> {
    if (!this.isConfigured()) throw new ServiceUnavailableException('Video creation is not available right now.');
    const models = this.modelsToTry(plan, tier, !!image);
    const startedAt = Date.now();
    let lastError: Error = new ServiceUnavailableException('Could not create the video. Please try again.');
    const failures: string[] = [];

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const seconds = closestDuration(model, plan.seconds, maxVideoSeconds(tier));
      try {
        const video = await this.callModel(model, plan, seconds, image, onStatus);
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

  private async callModel(model: VideoModel, plan: VideoPlan, seconds: number, image?: string, onStatus?: (status: string) => void) {
    const submit = await this.fetchImpl(`${this.settings.baseUrl}/videos`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        model: model.id,
        prompt: plan.prompt,
        duration: seconds,
        resolution: model.resolution,
        aspect_ratio: closestVideoAspect(model, plan.aspectRatio),
        ...(model.audio ? { generate_audio: plan.audio } : {}),
        ...(image && model.acceptsImage ? { frame_images: [{ type: 'image_url', image_url: { url: image }, frame_type: 'first_frame' }] } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const job: any = await submit.json().catch(() => ({}));
    if (!submit.ok || !job?.id) throw this.failure(model, submit.status, String(job?.error?.message ?? job?.error ?? `HTTP ${submit.status}`));

    const deadline = Date.now() + JOB_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const poll = await this.fetchImpl(`${this.settings.baseUrl}/videos/${encodeURIComponent(job.id)}`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined);
      // A failed poll is retried on the next round
      if (!poll?.ok) continue;
      const state: any = await poll.json().catch(() => ({}));
      if (typeof state.status === 'string') onStatus?.(state.status);
      if (state.status === 'completed') {
        const content = await this.fetchImpl(`${this.settings.baseUrl}/videos/${encodeURIComponent(job.id)}/content?index=0`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(120_000),
        });
        if (!content.ok) throw new Error(`Video download failed (HTTP ${content.status})`);
        const type = content.headers.get('content-type') ?? '';
        const cost = Number(state.usage?.cost);
        return {
          data: Buffer.from(await content.arrayBuffer()),
          mediaType: /^video\/(mp4|webm|quicktime)$/.test(type) ? type : 'video/mp4',
          costUsd: Number.isFinite(cost) ? cost : undefined,
        };
      }
      if (['failed', 'cancelled', 'expired'].includes(state.status)) {
        throw this.failure(model, 200, String(state.error?.message ?? state.error ?? state.status));
      }
    }
    throw new Error(`Video job ${job.id} took longer than ${JOB_TIMEOUT_MS / 60_000} minutes`);
  }
}
