import { HttpException, HttpStatus, Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from '../llm/openrouter.settings.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import { BILLING_HINT, isBillingError } from '../llm/billing.js';
import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import type { UserTier } from '../llm/llm.types.js';
import {
  affordableImageModels,
  ASPECT_RATIOS,
  closestAspect,
  findImageModel,
  imageBudgetUsd,
  IMAGE_MODEL_BY_ID,
  IMAGE_STYLES,
  largestResolution,
  photoModelsFirst,
  pickImageModels,
  type AspectRatio,
  type ImageModel,
  type ImageStyle,
} from './image-models.js';
import { guessAspectRatio, guessImageStyle, inUserLanguage, wantsHighRes, wantsIllustration } from './image-intent.js';
import { ImagePromptTypeService, type ImagePromptTypeMatch } from './prompt-types/image-prompt-type.service.js';

// A request shorter than this ("ek aur", "make it darker", "same but at night") means little on
// its own: it is matched to a kind of picture together with what it follows (as for text)
const SHORT_PROMPT_TOKENS = 12;

/** The kind of picture the request matched (pgvector), for the plan and the request log. */
export interface PlannedPromptType {
  id: number;
  family: string;
  name: string;
  similarity: number;
  // The chosen model's combined benchmark score for it (0-10)
  score?: number;
}

/** What to create, decided from the user's request before any image model is called. */
export interface ImagePlan {
  style: ImageStyle;
  aspectRatio: AspectRatio;
  // Detailed English prompt for the image model
  prompt: string;
  // Short line shown with the picture, in the user's language
  reply: string;
  // Not allowed (sexual content, deepfakes of private people, gore, hate; a celebrity only in a
  // sexual or vulgar scene): `reply` explains, nothing is generated
  blocked: boolean;
  method: 'llm' | 'rules';
  // The model the planner judged best for this prompt (within the plan's budget)
  modelId?: string;
  // Logos / stickers on a see-through background
  transparent?: boolean;
  // The closest kind of picture (image prompt types) when it chose the model
  promptType?: PlannedPromptType;
  // The models to try, best benchmark score first, all affordable for this plan
  rankedModelIds?: string[];
  // A group photo or a crowd: made at the biggest size the plan's budget covers
  highRes?: boolean;
}

/** Choices the user made in the "Create image" panel; they win over the planner's guesses. */
export interface ImageOptions {
  style?: Exclude<ImageStyle, 'edit'>;
  aspectRatio?: AspectRatio;
}

export interface GeneratedImage {
  data: Buffer;
  mediaType: string;
  model: ImageModel;
  costUsd?: number;
  latencyMs: number;
  // Models tried before this one succeeded
  fallbackCount: number;
  // Why each of those failed ("x-ai/grok-imagine-image-quality: 400 …"), for the admin log
  failures?: string[];
  // The bigger size it was made at ("2K", "4K"); absent at the model's usual size
  resolution?: string;
}

/** The image model refused the request for content reasons: retrying another model won't help. */
export class ImageBlockedError extends HttpException {
  constructor(
    message = "I can't create that image. Please try a different idea.",
    // What the image provider said, for the admin log (never shown to the user)
    readonly detail?: string,
  ) {
    super({ statusCode: 422, code: 'image_blocked', message }, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/**
 * What to tell the user when the image models refuse a request. Most often it names a famous
 * character or brand (Doraemon, Mickey Mouse, Pikachu, Spider-Man…), which every image provider
 * blocks for copyright, so say so and suggest an original character instead, in their language.
 */
export function blockedImageReply(userText: string): string {
  if (/[ऀ-ॿ]/.test(userText)) {
    return 'यह इमेज नहीं बन पाई: इमेज बनाने वाले मॉडल इसे ब्लॉक करते हैं, अक्सर इसलिए कि इसमें कोई मशहूर कॉपीराइट वाला कैरेक्टर या ब्रांड (जैसे डोरेमोन, मिकी माउस) होता है। उसकी जगह अपना खुद का कैरेक्टर बताइए, जैसे "गोल सिर वाली एक प्यारी नीली रोबोट बिल्ली पेड़ पर बैठी हुई", मैं वो बना दूँगा।';
  }
  if (HINGLISH.test(userText)) {
    return 'Ye image nahi ban paayi: image banane wale models ise block kar dete hain, aksar isliye ki isme koi famous copyrighted character ya brand (jaise Doraemon, Mickey Mouse, Pikachu) hota hai. Uski jagah apna original character describe karo, jaise "gol sir wali ek cute neeli robot billi ped par baithi hui", main wo bana dunga.';
  }
  return "I couldn't create that one: the image models block it, usually because it shows a famous copyrighted character or brand (like Doraemon, Mickey Mouse or Pikachu), a real person, or adult content. Describe an original character instead, for example \"a cute blue robot cat with a round head sitting in a tree\", and I'll make it.";
}

/** Saved as Leo's reply when no picture could be made, so the chat doesn't look ignored when reopened. */
export function failedImageReply(userText: string): string {
  if (/[ऀ-ॿ]/.test(userText)) return 'माफ़ कीजिए, इस बार इमेज नहीं बन पाई। यह आपकी रोज़ की सीमा में नहीं गिनी गई; थोड़ी देर बाद फिर से कोशिश कीजिए।';
  if (HINGLISH.test(userText)) return 'Maaf kijiye, is baar image nahi ban paayi. Ye aapki daily limit mein nahi gini gayi; thodi der baad dobara try karo.';
  return "Sorry, the image couldn't be created this time. It wasn't counted against your daily limit; please try again in a little while.";
}

// One value or choice per thing: a range copied into the prompt ("X – Y") made the image model draw
// the thing twice (15 Dec 2026)
const PLANNER_GUIDE = `You plan a picture for an AI image generator. Read the user's request (English, Hindi or Hinglish) and reply with JSON only:
{"style": "photo|text|illustration|logo", "aspect_ratio": "1:1|16:9|9:16|4:3|3:4", "model": "<id from the list>", "transparent": false, "high_res": false, "prompt": "...", "reply": "...", "blocked": false}

- style: DEFAULT to "photo" (photorealistic real-world photography) for all scenes, people, animals, places, and objects — even playful, surreal or unusual actions (e.g. an animal playing cricket or driving a car), unless the user explicitly asks for another style. "text" = the picture must show readable words (poster, YouTube thumbnail, quote, banner, card, invitation, infographic, menu); "illustration" = ONLY when the user asks for art, anime, cartoon, claymation, painting, watercolour, 3D, fantasy art, comic, sketch or drawing; "logo" = logo, icon, sticker, brand mark.
- aspect_ratio: the shape the user asked for; otherwise 16:9 for YouTube thumbnails, banners, desktop wallpapers and landscapes; 9:16 for stories, reels and phone wallpapers; 3:4 for posters and flyers; else 1:1.
- prompt: a detailed English prompt for the generator, 40 to 120 words: subject, setting, composition, lighting, colours, mood, and the medium or camera. When style is "photo", make it look like a genuine real-life photograph (real textures, natural fur/skin/materials, real daylight/studio lighting, DSLR camera optics and depth of field — never cartoon, clay, 3D render or animation). Keep every detail the user gave. Words that must appear in the picture go in double quotes, copied exactly (keep their language). Don't add any text to the picture that the user didn't ask for, except the name of a real place the user named, on a sign or banner where one would really be (e.g. "WANKHEDE STADIUM" on a stadium banner). Show that place's atmosphere too, e.g. at a stadium the home team's colours and kit (Mumbai Indians blue at Wankhede), but no brand or sponsor logos the user didn't ask for. Each thing appears exactly as many times as asked: give it one value or one choice, never a range or alternatives ("a 2-litre bottle", not "a 1 – 2 litre bottle"; "a red car", not "a red or blue car"), or both get drawn.
- A group photo or a crowd: frame it so the front row is large and close to the camera (not a wide-angle lens or a far-away shot), with the front row's faces and eyes sharp and in focus.
- A sport: when the user only names someone playing it (e.g. "Ronaldo playing cricket in Wankhede"), make a hero shot of that person: a medium close-up in a real playing pose (a batsman in his stance in front of the stumps), without other players. Show the whole match (bowler, wicketkeeper, fielders) only when the user asks for a match scene, a moment of play or those players.
- Any scene with several people: put each person where they really stand and facing the way they really face, and write their positions in "prompt". For a cricket match: the batsman at the crease in front of his stumps, side-on and facing the bowler; the bowler running in from the far end of the pitch, straight towards the batsman; the wicketkeeper crouched behind the batsman's stumps; the camera at the side of the pitch so the batsman and the bowler are both in view.
- reply: one short friendly sentence to the user, in the same language and script they wrote in (Hinglish stays Hinglish in Latin letters), naming what THIS picture shows (for a request for a red panda painting: "Here's your watercolour red panda!"; in Hinglish: "Ye rahi aapki red panda painting!"). Never name anything that isn't in this picture. No questions, no description of how it was made.
- If you keep a request tasteful instead of how it was asked (e.g. "hot clothes" or "sexy" become stylish, non-revealing clothes), say so honestly in the reply in a few words, in the user's language: "Ye rahi aapki photo, kapde stylish rakhe hain, revealing nahi." / "Here's your portrait, styled in elegant (not revealing) clothes." Never pretend it is exactly what was asked.
- blocked: true only for sexual content or nudity, anything sexual involving someone who may be a minor, realistic pictures meant to deceive about a private person (not a celebrity), graphic gore, or hate symbols. Then "prompt" is "" and "reply" politely says you can't create that, in the user's language.
- A celebrity or public figure (a film star, sportsperson, singer…) may be shown as a realistic photo in any scene the user asks for (for example Ronaldo in Indian clothes playing football at Lord's): make it, with their name in "prompt". Block it only when the scene is sexual, nude, vulgar or obscene.
- A celebrity or public figure is the hero of the picture: a medium close-up with their face large, clear and fully visible, so they are recognisable at once. Nothing covers the face (no helmet, cap, sunglasses or mask) unless the user asks for it.
- model: the id of the image model below that will make the best picture for THIS request: match its "best for" to what the picture needs most (readable words → a text model; a real-looking photo or person → a photo model; art, anime, painting → an illustration model; a logo → a logo model; editing the user's photo → an editing model). Words to show in Hindi (Devanagari) or another non-Latin script → a qwen model when one is listed. A model marked "photos only" may be chosen only when "style" is "photo". When two fit equally, prefer the faster one.
- Write "prompt" the way the chosen model's "prompt tip" says.
- transparent: true only for a logo, icon or sticker the user wants on a transparent / no background, or a cut-out of a product.
- high_res: true only for a group photo, a team photo or a crowd (about 10 or more people in the picture). Otherwise false, even when the user asks for HD, 4K, high quality or high resolution: the usual size is already HD.
- Always answer with the JSON object above and nothing else, even when you won't make the picture (then "blocked": true). You are not Leo: never answer or continue the conversation, never give instructions or steps, and never say you can't create or edit images (the app creates the picture from your JSON).`;

// How each family of image models reads a prompt best, so the planner writes for the model it picked
const PROMPT_TIPS: [prefix: string, tip: string][] = [
  ['openai/', 'clear, direct instructions; it follows long, detailed prompts precisely'],
  ['google/', 'natural sentences describing the scene like a photographer: subject, setting, lighting, camera and lens'],
  ['black-forest-labs/', 'a rich visual description; name the art style and medium in the first sentence'],
  ['recraft/', 'short and specific (20 to 40 words): the subject, the design style (flat, vector, minimal, line art) and the colours; no long scene'],
  ['qwen/', 'exact words in double quotes with their script and placement on the picture, then the layout and style'],
];
const promptTip = (m: ImageModel) => PROMPT_TIPS.find(([prefix]) => m.id.startsWith(prefix))?.[1] ?? 'a detailed visual description: subject, setting, composition, lighting and mood';

/** The models the planner may choose from, one line each; ones above `generalBudgetUsd` are for photos only. */
const modelList = (models: ImageModel[], generalBudgetUsd = Infinity) =>
  '\n\nImage models available for this user (id: best for; prompt tip; price; time):\n' +
  models
    .map((m) => `- ${m.id}: ${m.bestFor}; prompt tip: ${promptTip(m)}; $${m.estCostUsd.toFixed(3)}; ~${m.seconds}s${m.estCostUsd > generalBudgetUsd + 1e-9 ? '; photos only' : ''}`)
    .join('\n');

/**
 * The small model that plans each picture and video. A capable one writes much better prompts
 * and picks better models, for a tiny fraction of an image's price (IMAGE_PLANNER_MODEL overrides).
 */
export function mediaPlannerModel(routingConfig: RoutingConfig, override = process.env.IMAGE_PLANNER_MODEL): string {
  return override || (routingConfig.freeMode ? routingConfig.classifier.llmModel : 'anthropic/claude-haiku-5.5');
}

// The kind of picture the request matched and the model with the best benchmark score for it:
// the planner writes the prompt for that model instead of choosing one
const TYPED_NOTE = (types: string, model: ImageModel, style?: ImageStyle) =>
  `\n\nThis request is a picture of this kind: ${types}. It will be made by ${model.name}, the model that scores best for this kind of picture: set "model" to "${model.id}" and write "prompt" the way its tip says: ${promptTip(model)}.` +
  (style ? ` Use "style": "${style}".` : '');

const OPTIONS_NOTE = (o: ImageOptions) =>
  `\n\nThe user chose${o.style ? ` the style "${o.style}"` : ''}${o.style && o.aspectRatio ? ' and' : ''}${o.aspectRatio ? ` the shape ${o.aspectRatio}` : ''}: use exactly that.`;

const EDIT_NOTE = (n: number) =>
  `\n\nThe user attached ${n} picture(s) to change. Write "prompt" as an instruction for the change only (for example "Remove the background and replace it with a clean white studio background; keep the person, pose and lighting exactly the same."). Use "style": "photo".` +
  ' When the pictures are shown to you, look at them carefully and name what must stay (objects, text, colours, layout). If a picture is a floor plan, drawing or sketch, the result must follow it exactly: the same room shape, walls, doors, windows, furniture positions and labelled dimensions, turned into a realistic design.' +
  // The user asks for a fix with a photo, Leo explains it in text, then "give edit image" (15 Dec 2026)
  ' When the user asks for an edited picture of something Leo just explained in the conversation (a fix, a correction, a rewiring, a suggested change), the change is exactly what Leo\'s latest reply says: write it as concrete edits to this picture (what moves where, what is added, removed or reconnected) and keep everything else as it is. Never write a generic retouch (lighting, colour correction) instead.' +
  ' Keep the picture\'s medium and look: a diagram, screenshot, chart, drawing or render stays exactly that (same flat style, colours, labels and layout), never turned into a photograph or "realistic" unless the user asks for it; the photo rules above are for photographs only.';

// The picture to change is Leo's own earlier result (any kind of picture): its earlier changes are
// already in it. Prompts that repeated every earlier change or described the whole picture again
// buried the one new change and the same picture came back; the change alone worked (15 Dec 2026)
const OWN_PICTURE_NOTE =
  '\n\nThe picture to change is one Leo made earlier in this chat: every change asked for before is already in it. Write "prompt" with ONLY the new change: what the user\'s LAST message asks for (or what Leo explained since that picture). ' +
  'Start with that change in plain words and point at the exact thing by where it is in the picture and what it looks like (for example "Make the man on the left look about ten years older: fine lines around the eyes, a little grey at the temples", ' +
  '"Change the headline at the top to read Diwali Sale, same font, colour and position", "Remove the second of the two lamps on the right-hand table, so exactly one remains"), ' +
  'then one sentence: "Change nothing else; keep everything else exactly as it is." Never repeat earlier changes or describe the whole picture again: a long description buries the one change and the picture comes back unchanged.';
// Also next to the request: with the system note alone, 1 replay in 2 still repeated every correction
const OWN_PICTURE_HINT =
  '\n\n(The attached picture is Leo\'s earlier result: the earlier changes are already in it. Write "prompt" as only the change asked for here, pointing at the exact part, then "Change nothing else.")';

// The conversation, plus what Leo's latest picture shows: "another one", "same but at night" and
// "iska gif bana do" keep the same subject instead of inventing a new one
const CONTEXT_NOTE = (context: string) =>
  `\n\nThe conversation so far, for context only. The picture is for the user's LAST message: take names, places, products and details it refers to from here. ` +
  `When they ask for the same picture again, another one, a variation or "isi jaisa", keep the subject, people, clothes, setting and style of Leo's latest picture and change only what they ask. Otherwise, for a new scene or subject, do NOT copy an earlier cartoon or illustration style unless the user explicitly asks for that style — default to realistic "photo".\n<conversation>\n${context}\n</conversation>`;

const INTENT_GUIDE = `You decide what the user's LAST message asks Ask Leo to make now. The app creates pictures, videos and GIFs itself; you only decide, by the meaning of the message in any language or spelling (English, Hindi, Hinglish, typos). Reply with JSON only: {"action": "create" | "edit" | "video" | "animate" | "gif" | "animate_gif" | "none"}
- "create": a new picture now ("image generate krke do bhai", "ek banner bana do", "realistic sa bana ke do", "show me how it would look", "ek aur bana do"), including a picture described earlier in the chat.
- "edit": a change to the existing picture ("make it realistic", "usmein products bhi dikhao", "background dark karo", "text bada karo").
- "video": a new video, clip or reel ("ek chhota video bana do", "ek reel chahiye"), also a scene or action described with a length in seconds even without the word video ("two friends arguing about cricket at a tea stall, 10 sec", "jungle mein sher daudta hua 8 second"). A question or a text task with a time ("explain photosynthesis in 30 seconds", "a 10 second ad script") stays "none".
- "animate": the existing picture turned into a video ("isko video bana do", "make it move", "animate this").
- "gif": a new GIF or animated sticker made from a description ("a gif of a dancing cat", "happy diwali ka gif bana do").
- "animate_gif": the existing picture turned into a GIF or animated image ("is image ka gif bana do", "convert this to gif", "same ka animated gif", "this is not a gif, make it animated").
- "none": everything else: questions (also "can you make images / videos / gifs?"), text answers, documents, Excel / PDF / Word / PowerPoint files, code, video scripts, advice about pictures or videos, or writing a prompt for them to use elsewhere.
  Anything built with code is "none", even with words like design, layout, modern, UI, banner or look: a web page, website, landing page, app, form, dashboard, component or template in any language ("mujhe ek php ka page bana ke do with modern design and layout", "html css se ek landing page banao", "react me login form with modern UI", "portfolio website bana do"). Only an explicit picture of it ("is website ka mockup image bana do", "app ka logo") is "create".
  Also "none": a reaction or complaint about Leo's last result that doesn't ask for a new one ("yeh kya bana diya?", "bhai same hai", "kaha hai?", "okay?", "sunle meri", "acha nahi lag raha, tu bata kya karein?", "did you understand the drawing?"); asking Leo's opinion or ideas; telling Leo NOT to make anything ("don't create any image", "image mat banao") or to discuss first ("pehle discuss karte hain"). Leo answers those in text.
  A complaint WITH a clear request for a new version ("acha nahi laga, dusra bana do", "make it better") is "create" / "edit" / "video".
A video of a storyboard, script, plan or scene list ("is storyboard ki video banao") films the scenes it describes: "video", not "animate".
A GIF is always "gif" or "animate_gif", never "create" or "edit": a still picture is not a GIF.`;

// Whether a picture request first needs an answer worked out: "correct this and give image" went
// straight to the image model, which only tidied the user's own mistakes (15 Dec 2026)
const SOLVE_GUIDE = `You decide whether a request for a picture first needs Leo to work out an answer. Reply with JSON only: {"solve_first": true | false}
- true: the picture must show the solution to a problem the user asks Leo to solve, fix, correct, complete or check: something with a right and a wrong answer that has to be worked out before it can be drawn. For example: correct the connections / mistakes in this picture and give the image, fix this diagram or layout and show it, solve this puzzle and show the solved one, draw the correct version, complete the missing parts, "sahi karke image do", "galti theek karke photo bana do". Also a new technical picture whose details must be right and have to be worked out first: the correct wiring or circuit for something, a labelled technical diagram, the steps of a procedure, a chart of real figures. In any language.
- false: everything else: a picture described directly ("a cat on a sofa", "a poster that says Sale"), a change of look or content the user states themselves ("make it darker", "add a hat", "change the background", "make it realistic"), variations or another one, and drawing an answer Leo ALREADY gave in the conversation ("give edit image" right after Leo explained the fix: the answer is written, it only needs drawing).`;

// What the user told Leo earlier (long-term memory), e.g. "discuss image ideas before creating"
const PREFERENCES_NOTE = (memories: string[]) =>
  `\n\nWhat this user told Leo earlier (follow it):\n${memories.map((m) => `- ${m}`).join('\n')}\n` +
  'If they want ideas discussed before anything is created, choose an action other than "none" only when the LAST message clearly says to make it now ("ab bana do", "go ahead", "create it").';

// Leo's newest creation in the chat is a video: changes to it are a new video, not a picture
const VIDEO_FOLLOW_UP_NOTE =
  '\n\nLeo\'s latest creation in this chat is a VIDEO. A change or follow-up to it ("different camera angles", "zoom in zoom out", "add a Bollywood song", "make it 10 seconds", "same scene part 2", "this is not looking good, make it better", "Hindi mein chahiye, Hindi audio", "audio Hindi karo", "real drone shot hona chahiye", "nature mat dikhao") is "video" (or "gif" if it was a GIF), never "create" or "edit". Only an explicit picture / image / photo / poster request is "create". A reaction or question without a change ("kaisa laga?", "okay?") is still "none".';

/** What a message asks for: a new picture, a change to the existing picture, a video, a GIF, or a text answer. */
export type ImageIntent = 'create' | 'edit' | 'video' | 'animate' | 'gif' | 'animate_gif' | 'none';

const HINGLISH = /\b(?:banao|bana do|banade|bana de|bnao|bna de|mujhe|mera|meri|ek|ki|ka|ke|hai|karo|chahiye|chiye|aur|wala|wali|iski|iska|isko|isme|yeh|yee|bhai|nahi|nhi|mein)\b/i;
const defaultReply = (text: string) => (/[ऀ-ॿ]/.test(text) ? 'यह रही आपकी इमेज!' : HINGLISH.test(text) ? 'Ye rahi aapki image!' : "Here's your image!");
// The language of "reply", fixed from the user's message: after a greeting by name in the chat, an English
// "give edit image." got a Hinglish reply, which was then dropped for "Here's your image!" (15 Dec 2026)
export const replyLanguage = (text: string) => (/[ऀ-ॿ]/.test(text) ? 'Hindi (Devanagari script)' : HINGLISH.test(text) ? 'Hinglish (Hindi in Latin letters)' : 'English');
const REPLY_LANGUAGE_NOTE = (text: string) =>
  `\n\nThe user's LAST message is in ${replyLanguage(text)}: write "reply" in that language, whatever language the conversation used before.`;
// Also next to the request itself: the system note alone was ignored 2 times in 3
const withReplyLanguage = (text: string) => `${text.slice(0, 2000)}\n\n(Write "reply" in ${replyLanguage(text)}.)`;

// The planner's thinking (high effort, up to ~8k tokens) plus its JSON answer
const PLANNER_MAX_TOKENS = 10_000;
// An image takes 5-90 seconds depending on the model
const GENERATION_TIMEOUT_MS = 120_000;
// The best model plus one backup
const MAX_ATTEMPTS = 2;

/**
 * Image generation: a small model reads the request and plans the picture (kind, shape, a detailed
 * prompt), then the best image model for that kind within the plan's per-image budget creates it
 * through OpenRouter's Image API, with a backup model if the first one fails.
 */
@Injectable()
export class ImageGenerationService {
  private readonly logger = new Logger(ImageGenerationService.name);
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(
    private readonly client: OpenRouterClient,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
    // Without it (tests, or no database), the planner picks the model as before
    @Optional() private readonly promptTypes?: ImagePromptTypeService,
  ) {}

  /**
   * What a picture whose model the kind of picture chose may cost: in best model mode the safety
   * cap on every plan (the #1 model always makes it), otherwise the plan's budget.
   */
  typedBudgetUsd(tier: UserTier, style: ImageStyle): number {
    const own = imageBudgetUsd(tier, process.env, style);
    const { bestModel, imageMaxCostUsd } = this.routingConfig.promptTypes;
    return bestModel ? Math.max(own, imageMaxCostUsd) : own;
  }

  /**
   * The kind of picture the request is (pgvector, like the text prompt types). A short follow-up
   * ("ek aur", "make it darker", "same but at night") is matched together with what it follows:
   * the previous picture's description or the request before it. A style the user picked counts.
   */
  async matchPromptType(text: string, editing: boolean, requestId: string, options: ImageOptions = {}, followUpOf?: string): Promise<ImagePromptTypeMatch | null> {
    if (!this.promptTypes) return null;
    const own = `${options.style ? `${options.style}: ` : ''}${text.trim()}`;
    const input = followUpOf?.trim() && estimateTokens(text) < SHORT_PROMPT_TOKENS ? `${followUpOf.trim().slice(-600)}\n${own}` : own;
    return this.promptTypes.match(input, { editing }, requestId).catch(() => null);
  }

  /**
   * The matched kind's models this plan may use for this picture, best combined benchmark score
   * first (equal scores: cheaper, then faster). Empty when none is affordable or available.
   */
  rankByPromptType(match: ImagePromptTypeMatch, tier: UserTier, style: ImageStyle): { model: ImageModel; score: number }[] {
    const editing = style === 'edit';
    const allowed = new Set(affordableImageModels(tier, editing, this.typedBudgetUsd(tier, style)).map((m) => m.id));
    return match.models
      .map((m) => ({ model: IMAGE_MODEL_BY_ID.get(m.modelId), score: m.score }))
      .filter((m): m is { model: ImageModel; score: number } => !!m.model && allowed.has(m.model.id))
      .sort((a, b) => b.score - a.score || a.model.estCostUsd - b.model.estCostUsd || a.model.seconds - b.model.seconds);
  }

  /**
   * A photo or an edit in the chat: Nano Banana first, GPT Image 2.6 Sunburst its backup, then the
   * others (all within the plan's budget). Other kinds: nothing, the usual choice stands.
   */
  photoOrder(style: ImageStyle, tier: UserTier): Partial<ImagePlan> {
    if (style !== 'photo' && style !== 'edit') return {};
    const ranked = photoModelsFirst(style, pickImageModels(style, tier), (m) => m.id);
    return ranked.length ? { modelId: ranked[0].id, rankedModelIds: ranked.map((m) => m.id) } : {};
  }

  isConfigured() {
    return !!this.settings.apiKey;
  }

  /**
   * Decides what to create and which model makes it best: a small model reads the request, the
   * list of image models this plan can use (what each is best at, price, speed) and any choices
   * the user made, and returns the kind, shape, model and a detailed prompt. Falls back to word
   * rules and the ranked list when the planner is unavailable.
   */
  async plan(
    text: string,
    references: number,
    requestId: string,
    tier: UserTier = 'free',
    options: ImageOptions = {},
    // Recent turns of the chat, so "image generate krke do" knows what was being discussed
    context?: string,
    // The pictures to change (data URLs), so the planner sees them instead of guessing
    referenceUrls: string[] = [],
    // What a short follow-up continues (Leo's latest picture or the request before), for matching
    followUpOf?: string,
    // The pictures to change are Leo's own earlier results (a follow-up fix), not the user's
    leoPicture = false,
  ): Promise<ImagePlan> {
    const editing = references > 0;
    const allowIllustration = !!options.style || wantsIllustration(text);
    // Which kind of picture this is, and so which model scores best for it (pgvector)
    const rawMatch = this.client.isConfigured() ? await this.matchPromptType(text, editing, requestId, options, followUpOf) : null;
    const rawTopType = rawMatch?.types[0];
    // Unless the user asked for cartoon/anime/3D/art (or chose a style), don't let pgvector force an
    // ordinary or playful scene (e.g. a mouse playing cricket) into an illustration/clay type
    const ignoreTypedIllustration = !editing && !options.style && rawTopType?.style === 'illustration' && !allowIllustration;
    const typeMatch = ignoreTypedIllustration ? null : rawMatch;
    const topType = typeMatch?.types[0];
    // An editing kind ("sketch to realistic") without a picture to change is a new photo
    const typedStyle: ImageStyle | undefined = topType ? (topType.style === 'edit' ? 'photo' : topType.style) : undefined;
    const guessedStyle: ImageStyle = editing ? 'edit' : (options.style ?? typedStyle ?? guessImageStyle(text));
    const typedByScore = typeMatch ? this.rankByPromptType(typeMatch, tier, guessedStyle) : [];
    // Photos and edits: Nano Banana first, GPT Image 2.6 Sunburst its backup
    const typed = photoModelsFirst(guessedStyle, typedByScore, (m) => m.model.id);
    const best = typed[0];
    const typedFieldsOf = (list: typeof typed): Partial<ImagePlan> =>
      list[0] && topType
        ? {
            modelId: list[0].model.id,
            rankedModelIds: list.map((m) => m.model.id),
            promptType: { id: topType.id, family: topType.family, name: topType.name, similarity: topType.similarity, score: list[0].score },
          }
        : {};
    const typedFields = typedFieldsOf(typed);
    const fallback: ImagePlan = {
      style: guessedStyle,
      aspectRatio: options.aspectRatio ?? guessAspectRatio(text),
      prompt: text.trim(),
      reply: defaultReply(text),
      blocked: false,
      method: 'rules',
      modelId: pickImageModels(guessedStyle, tier)[0]?.id,
      ...this.photoOrder(guessedStyle, tier),
      ...typedFields,
      ...(wantsHighRes(text) ? { highRes: true } : {}),
    };
    if (!this.client.isConfigured()) return fallback;
    // The kind isn't known yet: offer what a photo may use (free users get more for photos),
    // marking the models other kinds can't use; a kind the user picked is used as is
    const generalBudget = imageBudgetUsd(tier);
    const offerBudget = imageBudgetUsd(tier, process.env, editing ? 'edit' : (options.style ?? 'photo'));
    const choices = affordableImageModels(tier, editing, offerBudget);
    const shown = referenceUrls.slice(0, 2);
    const primary = mediaPlannerModel(this.routingConfig);
    // A second, different model when the first gives no usable plan (an answer in prose, an outage):
    // without a plan the bare request ("give edit image.") goes to the image model (as for videos)
    const backup =
      process.env.IMAGE_PLANNER_FALLBACK_MODEL || (primary === this.routingConfig.classifier.llmModel ? 'anthropic/claude-haiku-5.5' : this.routingConfig.classifier.llmModel);
    try {
      const request = withReplyLanguage(text) + (references && leoPicture ? OWN_PICTURE_HINT : '');
      const askPlanner = async (withPictures: boolean, model: string) => {
        const res = await this.client.complete({
        requestId: `${requestId}:image-plan`,
        model,
        // Thinks carefully about what the picture must show (high effort). The thinking counts against
        // max_tokens: with 600 it used them up and the JSON came back empty or cut (Dec 2026), so
        // there is room for the thinking plus the answer
        maxTokens: PLANNER_MAX_TOKENS,
        reasoningEffort: 'high',
        jsonMode: true,
        timeoutMs: withPictures ? 90_000 : 60_000,
        messages: [
          {
            role: 'system',
            content:
              PLANNER_GUIDE +
              // The kind of picture chose the model: the planner writes for it; otherwise it picks one
              (best && typeMatch
                ? TYPED_NOTE(
                    typeMatch.types.map((t) => `${t.name} (${t.family})`).join(', '),
                    best.model,
                    editing || options.style ? undefined : guessedStyle,
                  )
                : modelList(choices, editing ? Infinity : generalBudget)) +
              (references ? EDIT_NOTE(references) : '') +
              (references && leoPicture ? OWN_PICTURE_NOTE : '') +
              (options.style || options.aspectRatio ? OPTIONS_NOTE(options) : '') +
              (context ? CONTEXT_NOTE(context) : '') +
              REPLY_LANGUAGE_NOTE(text),
          },
          {
            role: 'user',
            content:
              withPictures && shown.length
                ? [{ type: 'text', text: request }, ...shown.map((url) => ({ type: 'image_url' as const, image_url: { url } }))]
                : request,
          },
        ],
        });
        const content = res.content ?? '';
        try {
          return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
        } catch {
          // Keep what it said instead, so the log shows why. After Leo's long text answer it once
          // played Leo and replied in prose ("I can't generate or edit images in this chat…", 15 Dec 2026)
          throw new Error(`${model} did not answer with JSON (finish: ${res.finishReason ?? 'unknown'}): "${content.replace(/\s+/g, ' ').slice(0, 160)}"`);
        }
      };
      // Seeing the pictures is best; then the words alone; then the backup model
      const attempts: [boolean, string][] = [
        ...(shown.length ? ([[true, primary]] as [boolean, string][]) : []),
        [false, primary],
        ...(backup && backup !== primary ? ([[shown.length > 0, backup]] as [boolean, string][]) : []),
      ];
      let json: any;
      const reasons: string[] = [];
      for (const [withPictures, model] of attempts) {
        try {
          json = await askPlanner(withPictures, model);
          break;
        } catch (err) {
          reasons.push(`${model}${withPictures ? ' (with picture)' : ''}: ${(err as Error).message}`);
          this.logger.warn(`[${requestId}] Image planner failed (${reasons.at(-1)})`);
        }
      }
      if (!json) throw new Error(reasons.join(' | '));
      // A matched kind of picture fixes the style (its models were ranked within that budget)
      const plannerStyle = IMAGE_STYLES.find((s) => s === json.style && s !== 'edit');
      const normalizedPlannerStyle = plannerStyle === 'illustration' && !allowIllustration ? 'photo' : plannerStyle;
      const style = references ? 'edit' : (options.style ?? (best ? guessedStyle : undefined) ?? normalizedPlannerStyle ?? fallback.style);
      // Only a model this user may use for this kind of picture; otherwise the best ranked one
      const chosen = affordableImageModels(tier, editing, imageBudgetUsd(tier, process.env, style)).find((m) => m.id === json.model);
      return {
        style,
        aspectRatio: options.aspectRatio ?? ASPECT_RATIOS.find((r) => r === json.aspect_ratio) ?? fallback.aspectRatio,
        prompt: typeof json.prompt === 'string' && json.prompt.trim() ? json.prompt.trim().slice(0, 3000) : fallback.prompt,
        reply: inUserLanguage(text, typeof json.reply === 'string' ? json.reply.trim().slice(0, 300) : '', fallback.reply),
        blocked: json.blocked === true,
        method: 'llm',
        modelId: chosen?.id ?? pickImageModels(style, tier)[0]?.id,
        transparent: json.transparent === true,
        // A photo or an edit: Nano Banana first, GPT Image 2.6 Sunburst its backup, over the planner's
        // pick. A see-through background (only GPT models make one) keeps the order as it was
        ...(json.transparent === true ? {} : this.photoOrder(style, tier)),
        // The best benchmark score for the kind of picture wins over the planner's pick
        ...(json.transparent === true ? typedFieldsOf(typedByScore) : typedFields),
        // The planner judges it by meaning; the words alone ("group photo", "crowd") also count
        ...(json.high_res === true || wantsHighRes(text) ? { highRes: true } : {}),
      };
    } catch (err) {
      this.logger.warn(`[${requestId}] Image planner failed (${(err as Error).message}); using word rules`);
      return fallback;
    }
  }

  /**
   * What a message asks for, decided by its meaning rather than by word lists: a small model reads
   * it with the recent chat and says new picture, change to the existing picture, video, GIF or a
   * text answer. `hasPicture`: Leo made a picture recently or the user attached one now.
   * Returns null when the model can't be asked (the word rules decide then).
   */
  /**
   * Whether this picture request first needs an answer worked out (correct, fix, solve, complete):
   * Leo then answers in text with careful thinking and the picture is drawn from that answer.
   * False when the model can't be asked (the picture is made directly, as before).
   */
  async solveFirst(text: string, context: string, requestId: string): Promise<boolean> {
    if (!this.client.isConfigured()) return false;
    try {
      const res = await this.client.complete({
        requestId: `${requestId}:solve-first`,
        model: this.routingConfig.classifier.llmModel,
        maxTokens: 30,
        temperature: 0,
        jsonMode: true,
        timeoutMs: 6_000,
        messages: [
          { role: 'system', content: SOLVE_GUIDE },
          { role: 'user', content: `${context ? `<conversation>\n${context}\n</conversation>\n\n` : ''}LAST message: ${text.slice(0, 1000)}` },
        ],
      });
      return /"solve_first"\s*:\s*true/.test(res.content ?? '');
    } catch (err) {
      this.logger.warn(`[${requestId}] Solve-first check failed (${(err as Error).message}); making the picture directly`);
      return false;
    }
  }

  async intent(text: string, context: string, hasPicture: boolean, requestId: string, hasVideo = false, memories: string[] = []): Promise<ImageIntent | null> {
    if (!this.client.isConfigured()) return null;
    try {
      const res = await this.client.complete({
        requestId: `${requestId}:image-intent`,
        model: this.routingConfig.classifier.llmModel,
        maxTokens: 30,
        temperature: 0,
        jsonMode: true,
        timeoutMs: 6_000,
        messages: [
          {
            role: 'system',
            content:
              INTENT_GUIDE +
              (hasPicture
                ? '\n\nThere is an existing picture: one Leo made earlier in this chat or one the user attached.'
                : '\n\nThere is no existing picture in this chat, so "edit", "animate" and "animate_gif" are not possible.') +
              (hasVideo ? VIDEO_FOLLOW_UP_NOTE : '') +
              (memories.length ? PREFERENCES_NOTE(memories.slice(0, 20)) : ''),
          },
          { role: 'user', content: `${context ? `<conversation>\n${context}\n</conversation>\n\n` : ''}LAST message: ${text.slice(0, 1000)}` },
        ],
      });
      const action = /"action"\s*:\s*"(create|edit|video|animate|gif|animate_gif|none)"/.exec(res.content)?.[1] as ImageIntent | undefined;
      if (!action) return null;
      if (hasPicture) return action;
      // A change to Leo's video: the caller makes it a new video
      if (hasVideo && action === 'edit') return action;
      return action === 'edit' ? 'create' : action === 'animate' ? 'video' : action === 'animate_gif' ? 'gif' : action;
    } catch (err) {
      this.logger.warn(`[${requestId}] Image intent check failed (${(err as Error).message}); using the word rules`);
      return null;
    }
  }

  /**
   * The models to try: by benchmark score for the matched kind of picture when there is one,
   * otherwise the planner's model first, then the best backups for the kind (all within budget).
   */
  modelsToTry(plan: ImagePlan, tier: UserTier): ImageModel[] {
    const ranked = pickImageModels(plan.style, tier);
    if (plan.rankedModelIds?.length) {
      const allowed = new Set(affordableImageModels(tier, plan.style === 'edit', this.typedBudgetUsd(tier, plan.style)).map((m) => m.id));
      const byScore = plan.rankedModelIds.map((id) => findImageModel(id)).filter((m): m is ImageModel => !!m && allowed.has(m.id));
      if (byScore.length) return [...byScore, ...ranked.filter((m) => !byScore.includes(m))].slice(0, MAX_ATTEMPTS);
    }
    const chosen = plan.modelId ? findImageModel(plan.modelId) : undefined;
    const allowed = chosen && affordableImageModels(tier, plan.style === 'edit', imageBudgetUsd(tier, process.env, plan.style)).some((m) => m.id === chosen.id);
    return [...(allowed ? [chosen] : []), ...ranked.filter((m) => m.id !== chosen?.id)].slice(0, MAX_ATTEMPTS);
  }

  /** Creates the picture with the chosen model, trying one backup on failure. */
  async generate(plan: ImagePlan, tier: UserTier, references: string[] = [], signal?: AbortSignal): Promise<GeneratedImage> {
    if (!this.isConfigured()) throw new ServiceUnavailableException('Image creation is not available right now.');
    const models = this.modelsToTry(plan, tier);
    const startedAt = Date.now();
    let lastError: Error = new ServiceUnavailableException('Could not create the image. Please try again.');
    const failures: string[] = [];
    // A picture that must be big: the biggest size of the model this plan's per-image budget covers
    const budgetUsd = imageBudgetUsd(tier, process.env, plan.style);

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      try {
        const resolution = plan.highRes ? largestResolution(model, budgetUsd) : undefined;
        const image = await this.callModel(model, plan, references, signal, resolution);
        return { ...image, model, latencyMs: Date.now() - startedAt, fallbackCount: i, ...(failures.length ? { failures } : {}), ...(resolution ? { resolution } : {}) };
      } catch (err) {
        // Content refusals and a used-up key fail the same way on every model: no backups
        if (err instanceof ImageBlockedError || err instanceof ServiceUnavailableException || signal?.aborted) throw err;
        lastError = err as Error;
        failures.push(`${model.id}: ${lastError.message}`.slice(0, 200));
        this.logger.warn(`Image model ${model.id} failed: ${lastError.message}${i + 1 < models.length ? '; trying the backup' : ''}`);
      }
    }
    throw lastError instanceof HttpException ? lastError : new ServiceUnavailableException('Could not create the image right now. Please try again.');
  }

  private async callModel(model: ImageModel, plan: ImagePlan, references: string[], signal?: AbortSignal, resolution?: string) {
    const timeout = AbortSignal.timeout(GENERATION_TIMEOUT_MS);
    const res = await this.fetchImpl(`${this.settings.baseUrl}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.settings.apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': this.settings.appName,
        ...(this.settings.appUrl ? { 'HTTP-Referer': this.settings.appUrl } : {}),
      },
      body: JSON.stringify({
        model: model.id,
        prompt: plan.prompt,
        // The closest shape this model supports (e.g. 16:9 → 3:2)
        aspect_ratio: closestAspect(model, plan.aspectRatio),
        ...model.params,
        ...(resolution ? { resolution } : {}),
        ...(plan.transparent && model.transparent ? { background: 'transparent' } : {}),
        ...(references.length && model.acceptsImages
          ? { input_references: references.map((url) => ({ type: 'image_url', image_url: { url } })) }
          : {}),
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body?.error) {
      const message = String(body?.error?.message ?? `HTTP ${res.status}`);
      // Content filters: the same request would be refused by any other model too
      // (not "not allowed": a parameter error like "aspect_ratio not allowed" is worth a backup model)
      if (/safety|moderation|content polic|inappropriate|violat|nsfw|prohibited|copyright|trademark/i.test(message)) {
        throw new ImageBlockedError(undefined, `${model.id}: ${message}`.slice(0, 300));
      }
      // (a 403 "Key limit exceeded" too: every backup model would fail the same way)
      if (isBillingError(res.status, message)) {
        this.logger.error(`${BILLING_HINT} (images): ${message}`);
        throw new ServiceUnavailableException('Image creation is temporarily unavailable.');
      }
      throw new Error(message.slice(0, 300));
    }
    const first = body?.data?.[0];
    if (typeof first?.b64_json !== 'string' || !first.b64_json) throw new Error('No image in the response');
    const cost = Number(body?.usage?.cost);
    return {
      data: Buffer.from(first.b64_json, 'base64'),
      mediaType: typeof first.media_type === 'string' && /^image\/(png|jpeg|webp)$/.test(first.media_type) ? first.media_type : 'image/png',
      costUsd: Number.isFinite(cost) ? cost : undefined,
    };
  }
}
