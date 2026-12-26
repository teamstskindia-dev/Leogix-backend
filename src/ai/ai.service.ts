
import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ChatRequestDto, ChatMessage } from './dto/chat.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AUTO_MODEL, GREETING_SYSTEM_PROMPT, SYSTEM_PROMPT } from './models.js';
import { asksAboutThem, isGreeting, nameMemories, withoutNameMemories } from './greeting.js';
import type { AuthUser } from '../auth/authenticated-request.js';

import { LlmRouterService } from '../llm/llm-router.service.js';
import { GenerationError, LlmGatewayService, REPETITION, type GenerationResult } from '../llm/llm-gateway.service.js';
import { answeredBy, UsageTrackerService, type TrackContext } from '../llm/usage-tracker.service.js';
import { ModelRegistryService } from '../llm/model-registry.service.js';
import { RoutingError } from '../llm/layers/cost-optimizer.service.js';
import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import { OpenRouterClient, type ChatMessageParam } from '../llm/openrouter.client.js';
import { AttachmentsService, SLIDE_PHOTO_KIND, type ModelInput, type PublicAttachment, type TurnWithFiles } from '../uploads/attachments.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { blockedImageReply, failedImageReply, ImageBlockedError, ImageGenerationService } from '../images/image-generation.service.js';
import { asksForCode, asksYesOrNo, isHindiOrHinglish, isImageEditRequest, isImageRequest, mentionsPictures, refusesMedia } from '../images/image-intent.js';
import type { GeneratedImage, ImageOptions, ImagePlan } from '../images/image-generation.service.js';
import { criticalCount, ImageCheckService, type ImageCheckReport } from '../images/image-check.service.js';
import {
  blockedVideoReply,
  failedVideoReply,
  gifFallbackReply,
  lengthNote,
  missingSoundNote,
  notCountedNote,
  LOCAL_EDIT_MODEL_ID,
  VideoBlockedError,
  VideoFailedError,
  VideoGenerationService,
  videoPendingReply,
  type GeneratedVideo,
  type PreviousVideo,
  type VideoOptions,
  type VideoPlan,
  type SubmittedVideoJob,
} from '../videos/video-generation.service.js';
import { asksVideoChange, guessVideoSeconds, isVideoRequest, mentionsVideo, namesVideo, previousVideoUse, wantsGif } from '../videos/video-intent.js';
import { VideoIntelligenceService, type IntelligentVideo } from '../videos/video-intelligence.service.js';
import { videoToGif } from '../videos/gif.js';
import { firstFrame, withSoundOf } from '../videos/video-frames.js';
import { IMAGE_MODELS_BY_STYLE } from '../images/image-models.js';
import { clipSeconds, maxVideoSeconds, videoCostUsd } from '../videos/video-models.js';

// Leo's pictures in this many of its latest replies can still be changed ("usmein products dikhao")
const RECENT_IMAGE_REPLIES = 3;
// How often a "still making your video" status is sent while a clip is being made
const VIDEO_HEARTBEAT_MS = 5_000;
// How often a video job tells other instances it is still being waited for (see VideoJob)
const VIDEO_JOB_HEARTBEAT_MS = 60_000;

/**
 * A message that asks for a picture or a video: files to change (or animate), or Leo's own
 * recent pictures to change (or animate).
 */
interface ImageRequest {
  kind: 'image' | 'video';
  attached: string[];
  previous: { id: string; kind: string; userId: string | null }[];
  // The conversation (wider than the intent check's), so the planner knows what "bana do",
  // "same colours" or "my brand" refer to
  context: string;
  // The video is delivered as a looping GIF
  gif?: boolean;
  // Leo's latest clip, when this message may change or continue it (the planner decides)
  previousVideo?: Attachment;
  // What a short follow-up continues: Leo's latest picture, else the user's request before
  subject?: string;
  // What the user told Leo before (long-term memory), e.g. their brand name or colours
  memories?: string[];
}

/** Saved as Leo's reply when an answer could not be generated, in the user's language. */
export function failedChatReply(userText: string): string {
  if (/[ऀ-ॿ]/.test(userText)) return 'माफ़ कीजिए, इस बार जवाब नहीं बन पाया। कृपया अपना सवाल फिर से भेजिए।';
  if (isHindiOrHinglish(userText)) return 'Maaf kijiye, is baar jawab nahi ban paaya. Apna sawaal dobara bhejiye.';
  return "Sorry, I couldn't answer this time. Please send your message again.";
}

/** Added to a reply the gateway stopped because it started repeating itself. */
export function repetitionNote(userText: string): string {
  if (/[ऀ-ॿ]/.test(userText)) return '⚠️ जवाब दोहराया जाने लगा था, इसलिए उसे यहीं रोक दिया। कृपया सवाल दोबारा भेजिए।';
  if (isHindiOrHinglish(userText)) return '⚠️ Jawab repeat hone laga tha, isliye use yahin rok diya. Apna sawaal dobara bhejiye.';
  return '⚠️ The answer started repeating itself, so it was stopped here. Please send your question again.';
}

type GeneratedReply = { content: string; media: { kind: string; mimeType: string; prompt: string | null }[] };

/** "[Leo created a video in this reply. It shows: …]": what one of Leo's replies really contained. */
export function mediaNote(media: GeneratedReply['media']): string {
  const kinds = media.map((m) => (m.mimeType === 'image/gif' ? 'GIF' : m.mimeType.startsWith('video/') ? 'video' : 'picture'));
  const what = [...new Set(kinds)].join(' and ');
  const prompt = media.find((m) => m.prompt?.trim())?.prompt?.replace(/\s+/g, ' ').trim().slice(0, 300);
  return `[Leo created a ${what} in this reply and the user saw it${prompt ? `. It shows: ${prompt}` : ''}]`;
}

/**
 * Marks Leo's earlier replies that carried a picture / video / GIF it made. The browser only sends
 * their text ("Ye raha aapka video!"), so the models would otherwise think nothing was made and
 * apologise for a "fake" reply. Replies are matched by text, in order.
 */
export function withMediaNotes<T extends { role: string; content: string }>(messages: T[], replies: GeneratedReply[]): T[] {
  if (!replies.length) return messages;
  const pending = [...replies];
  return messages.map((m) => {
    if (m.role !== 'assistant' || !m.content?.trim() || m.content.includes('[Leo created a ')) return m;
    const i = pending.findIndex((r) => r.content.trim() === m.content.trim());
    if (i < 0) return m;
    const [reply] = pending.splice(0, i + 1).slice(-1);
    return { ...m, content: `${m.content.trim()}\n\n${mediaNote(reply.media)}` };
  });
}

/** The chat context plus what Leo's latest picture shows, so "same", "another one" or "iska gif" keep its subject. */
export function withPictureNote(context: string, pictures: { extractedText?: string | null }[]): string {
  const prompt = pictures.find((p) => p.extractedText?.trim())?.extractedText?.trim();
  if (!prompt) return context;
  return `${context}${context ? '\n' : ''}(Leo's latest picture in this chat shows: ${prompt.replace(/\s+/g, ' ').slice(0, 800)})`;
}

// A still picture named outright: "video thumbnail banao", "make a poster for my video"
const STILL_PICTURE = /\b(?:image|images|photo|photos|picture|pictures|pic|pics|poster|thumbnail|wallpaper|logo|banner|tasveer)\b|तस्वीर|फोटो|इमेज|पोस्टर|थंबनेल/i;
// A photo or picture named as what the message is about (a logo or a print to add is not one)
const NAMES_PHOTO = /\b(?:image|images|photo|photos|picture|pictures|pic|pics|tasveer)\b|तस्वीर|फोटो|इमेज/i;

/** Adds what Leo's latest video shows, so "same scene", "part 2" or "more angles" keep its subject. */
export function withVideoNote(context: string, video?: { extractedText?: string | null }): string {
  const prompt = video?.extractedText?.trim();
  if (!prompt) return context;
  return `${context}${context ? '\n' : ''}(Leo's latest video in this chat shows: ${prompt.replace(/\s+/g, ' ').slice(0, 800)})`;
}

/** The turns before the latest message, shortened, as "User: … / Leo: …" lines. */
export function recentContext(messages: { role: string; content: string }[], turns = 4): string {
  return messages
    .slice(0, -1)
    .slice(-turns)
    .filter((m) => m.content?.trim())
    .map((m) => `${m.role === 'user' ? 'User' : 'Leo'}: ${m.content.trim().replace(/\s+/g, ' ').slice(0, 400)}`)
    .join('\n');
}

/**
 * The conversation for the picture / video planners: the messages before the latest one (up to
 * the window the client sends), newest kept first within a character budget. Wider than
 * recentContext (4 turns, for the quick intent check): a brand name or colours said ten messages
 * earlier still reach the planner. Older messages reach it through the chat's summary.
 */
export function conversationContext(
  messages: { role: string; content: string }[],
  maxMessages = 12,
  perMessage = 400,
  totalChars = 3600,
  latestReply = 2000,
): string {
  const lines: string[] = [];
  let used = 0;
  for (const [i, m] of messages.slice(0, -1).slice(-maxMessages).reverse().entries()) {
    const text = m.content?.trim().replace(/\s+/g, ' ');
    if (!text) continue;
    // Leo's reply right before the request keeps more: "give edit image" after an explanation draws
    // what it said, and the fix was past the first 400 characters (15 Dec 2026).
    // Its extra length doesn't take room from older messages.
    const latest = i === 0 && m.role === 'assistant';
    const line = `${m.role === 'user' ? 'User' : 'Leo'}: ${text.slice(0, latest ? latestReply : perMessage)}`;
    const counted = latest ? Math.min(line.length, perMessage + 5) : line.length;
    if (used + counted > totalChars) break;
    lines.unshift(line);
    used += counted + 1;
  }
  return lines.join('\n');
}

/** Whether the pictures to change are all ones Leo made (saved under <userId>/generated/), not the user's uploads. */
export function isLeoPicture(userId: string, pictures: { storagePath?: string | null }[]): boolean {
  return pictures.length > 0 && pictures.every((p) => !!p.storagePath?.startsWith(`${userId}/generated/`));
}

/** The user's latest message text. */
function lastUserText(dto: ChatRequestDto): string {
  const last = dto.messages?.at(-1);
  return (last?.role === 'user' ? last.content : dto.prompt) ?? '';
}

// For "correct this and give the image": the answer is drawn as a picture right after it
export const SOLVE_THEN_DRAW_NOTE =
  'The user also asked for a picture of the result. First work out the correct solution carefully and give it completely and concretely (exactly what goes where, what is added, removed, moved or reconnected), so it can be drawn exactly. ' +
  'Right after your answer the app itself makes the picture from it and shows it under your answer: do not say you cannot create or edit images, do not describe the picture, and do not ask whether to make it.';

/** The newer of two sets of pictures (Leo's latest, the user's latest upload); either may be empty. */
export function newestPictures<T extends { createdAt?: Date | string | null }>(leo: T[], user: T[]): T[] {
  const time = (set: T[]) => Math.max(0, ...set.map((p) => (p.createdAt ? new Date(p.createdAt).getTime() : 0)));
  if (!user.length) return leo;
  if (!leo.length) return user;
  return time(user) > time(leo) ? user : leo;
}

/**
 * The planner's context with what came before the visible messages: the chat's running summary
 * (messages older than the window the client sends) and what the user told Leo in any chat.
 */
export function withEarlierContext(context: string, summary?: string | null, memories: string[] = []): string {
  const parts = [
    ...(summary?.trim() ? [`(Earlier in this chat, summarised: ${summary.trim().replace(/\s+/g, ' ').slice(0, 1200)})`] : []),
    ...(memories.length ? [`(What the user told Leo before: ${memories.slice(0, 10).map((m) => m.replace(/\s+/g, ' ').slice(0, 200)).join('; ')})`] : []),
  ];
  return [...parts, context].filter(Boolean).join('\n');
}

/** What a short follow-up ("ek aur", "make it darker") continues: Leo's latest picture, else the request before. */
export function followUpSubject(messages: { role: string; content: string }[], pictures: { extractedText?: string | null }[]): string | undefined {
  const picture = pictures.find((p) => p.extractedText?.trim())?.extractedText?.trim();
  if (picture) return picture.slice(0, 800);
  return messages.slice(0, -1).filter((m) => m.role === 'user' && m.content?.trim()).at(-1)?.content.trim().slice(-800);
}

/** What the user sees before the clip is planned: a GIF is never called a video. */
export function videoStartLabel(fromImage = false, gif = false): string {
  if (gif) return fromImage ? 'Turning your picture into a GIF…' : 'Creating your GIF…';
  return fromImage ? 'Bringing your picture to life…' : 'Creating your video…';
}

/** "Creating a 5-second wide video…": what the user sees while the clip is made. */
export function videoProgressLabel(plan: Pick<VideoPlan, 'aspectRatio' | 'seconds' | 'previous' | 'localEdit' | 'faceSwap'>, fromImage = false, gif = false): string {
  if (plan.localEdit) return 'Editing your video…';
  if (plan.faceSwap) return 'Putting the face into your video…';
  if (plan.previous === 'redo') return 'Making your video again…';
  if (plan.previous) return plan.previous === 'edit' ? 'Editing your video…' : 'Continuing your video…';
  if (gif || fromImage) return videoStartLabel(fromImage, gif);
  const shape = { '16:9': 'wide', '9:16': 'vertical', '1:1': 'square' }[plan.aspectRatio];
  return `Creating a ${plan.seconds}-second ${shape} video…`;
}

// Words that point at a picture already in the chat: "isko video bana do", "animate this"
const REFERS_TO_PICTURE = /\b(?:isko|isse|ise|iska|ye|yeh|this|it|that|same|is (?:photo|image|picture|pic|banner|logo))\b/i;

/** "Creating a wide illustration…": what the user sees while the picture is made. */
export function imageProgressLabel(plan: Pick<ImagePlan, 'style' | 'aspectRatio'>): string {
  if (plan.style === 'edit') return 'Editing your picture…';
  const shape = { '1:1': 'square', '16:9': 'wide', '9:16': 'tall', '4:3': 'landscape', '3:4': 'portrait' }[plan.aspectRatio];
  const kind = { photo: 'photo', text: 'design with text', illustration: 'illustration', logo: 'logo' }[plan.style];
  return `Creating a ${shape} ${kind}…`;
}
import { isFreeModel, ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import type { CandidateModel, RoutingDecision, UserTier, WebSource } from '../llm/llm.types.js';
import type { Attachment, Prisma } from '@prisma/client';
import { QuotaService, type QuotaSubject } from '../quota/quota.service.js';
import { isUnlimitedUser } from '../quota/unlimited.js';
import { ConversationMemoryService } from './conversation-memory.service.js';
import { UserMemoryService, type MemoryItem } from './user-memory.service.js';
import { asksAboutLeo, findLeak, identityReply, isIdentityQuestion, LeakGuard, sanitizeAnswer } from './identity-guard.js';
import {
  currentDateLine,
  isMultiPart,
  needsWebSearch,
  WEB_ANSWER_GUIDE,
  WEB_ON_DEMAND_GUIDE,
  WEB_UNAVAILABLE_GUIDE,
} from './web-search.js';
import { assembleChatMessages } from './message-format.js';
import { CLIENT_HISTORY_WINDOW, trimHistory } from './history-window.js';
import { systemPromptParts } from './system-prompt.js';
import { currentDeckNote, DeckPhotos, latestDeck, readyPhotos, SLIDES_MAX_PHOTOS, SLIDES_MODEL, SLIDES_PHOTO_MODEL, wantsSlides, withoutPhotos } from './slides.js';
import { askedMediaChoice, makesSomething, mediaChoice, mediaChoiceQuestion } from './media-choice.js';
import {
  gridFromPictureReply,
  hasSudokuInText,
  SUDOKU_PICTURE_PROMPT,
  SUDOKU_UNREAD_NOTE,
  sudokuNote,
  sudokuReadScore,
  sudokuRecheckPrompt,
  wantsSudokuFromPicture,
  type SudokuGrid,
} from './sudoku.js';
import { MODEL_CATALOG } from '../llm/config/model-catalog.js';
import { progressLabel } from './progress-label.js';

// How far back a follow-up about a Sudoku looks for the picture it was sent in
const RECENT_SUDOKU_TURNS = 12;
// Vision models that read a Sudoku picture, at the same time (env SUDOKU_VISION_MODELS, comma-separated)
const SUDOKU_VISION_MODELS = 'anthropic/claude-sonnet-5.5,moonshotai/kimi-k2.6';
const SUDOKU_READ_TIMEOUT_MS = 20_000;
// Reads the picture again when every first read breaks the rules (env SUDOKU_RECHECK_MODEL)
const SUDOKU_RECHECK_MODEL = 'anthropic/claude-sonnet-5.5';
const SUDOKU_RECHECK_TIMEOUT_MS = 45_000;
import { PreambleFilter, stripPreamble } from './preamble-filter.js';

const DEFAULT_TITLE = 'New Chat';
// Title for chats that start with a greeting; replaced once the user asks something real
const GREETING_TITLE = 'General Discussion';
const ABOUT_TITLE = 'About Leo';

// "Enhance prompt": turns a rough draft into a clear, complete request, the way a prompt expert would
const ENHANCE_GUIDE = `Convert the user input into a professionally written prompt by a World Class Prompt Engineer. without changing the meaning of the user input. in order for the get the best output of what user is asking.`;

// "Create image" mode in the composer: the draft is always a picture to create
const ENHANCE_IMAGE_NOTE = `

The user is in "Create image" mode: the improved prompt describes the picture to create. Start with "Create an image of", then the subject, setting, what is happening, colours, lighting, mood and art style (photo, watercolour, 3D, cartoon…) when the user gave or clearly implied one. Words that must appear in the picture go in double quotes. 2 to 4 sentences.`;
const SYSTEM_PROMPT_TOKENS = estimateTokens(SYSTEM_PROMPT);
const GREETING_PROMPT_TOKENS = estimateTokens(GREETING_SYSTEM_PROMPT);

export interface PreparedChat {
  // Only when the request sets one; otherwise the gateway uses the task's default
  temperature?: number;
  // One system message, then strictly alternating user/assistant turns (text, or text +
  // images/PDFs for turns that carry uploaded files)
  messages: ChatMessageParam[];
  decision: RoutingDecision;
  track: TrackContext;
  // The user's latest message (the fixed identity reply answers in its language)
  userText: string;
  // Set when the message asks about the assistant itself: answered with this, no model call
  fixedReply?: string;
  // Only set when the chat is persisted (logged-in user + conversationId)
  conversationId?: string;
  // Id the reply is saved under (sent to the page, e.g. for thumbs up / down)
  replyId: string;
  titlePromise?: Promise<string | undefined>;
  // Whose daily web-search allowance a search the model chooses to run counts against
  quotaSubject: QuotaSubject;
  // What the page shows while Leo works on it ("Solving your Sudoku", "Writing the code")
  progressLabel?: string;
  // "Correct this and give the image": after the answer, the picture is drawn from it (same reply)
  thenImage?: { request: ImageRequest; userId: string };
  // A presentation to make or change. Photos are made for a logged-in user's saved chat only
  // (`userId`); `photos` are the ones its deck has already
  slides?: { userId?: string; photos: Set<string> };
}

/** A request to create (or change) a picture instead of answering in text. */
export interface PreparedImage {
  image: {
    userId: string;
    // Pictures to change, as data URLs (attached now, or the one Leo just made)
    references: string[];
    // Style / shape the user picked in the "Create image" panel
    options?: ImageOptions;
    // The conversation (with the chat's summary and the user's preferences), so the planner
    // knows what "bana do" refers to
    context?: string;
    // What a short follow-up continues, for matching the kind of picture
    subject?: string;
    // The pictures to change are Leo's own earlier results: the planner writes only the new change
    leoPicture?: boolean;
  };
  track: TrackContext;
  // What the user asked for (planned into the image prompt)
  userText: string;
  conversationId?: string;
  // Id the reply is saved under (sent to the page, e.g. for thumbs up / down)
  replyId: string;
  titlePromise?: Promise<string | undefined>;
  quotaSubject: QuotaSubject;
  // Today's image counter this picture was taken from (given back if none is made)
  mediaKey: string;
  // Drawn from Leo's text answer just given (saved under replyId): the picture joins that reply,
  // and only a problem (still wrong, blocked, failed) is added to its text
  afterAnswer?: string;
}

/** Either a text answer or a picture. */
/** A request to create a short video clip. */
export interface PreparedVideo {
  video: {
    userId: string;
    // A picture to bring to life (first frame), as a data URL
    image?: string;
    // Leo's latest clip, to change or continue
    previousVideo?: PreviousVideo;
    // Shape the user picked in the "Create video" panel
    options?: VideoOptions;
    context?: string;
  };
  track: TrackContext;
  userText: string;
  conversationId?: string;
  // Id the reply is saved under (sent to the page, e.g. for thumbs up / down)
  replyId: string;
  titlePromise?: Promise<string | undefined>;
  quotaSubject: QuotaSubject;
  // Today's video counter this clip was taken from (given back if none is made)
  mediaKey: string;
}

export type Prepared = PreparedChat | PreparedImage | PreparedVideo;

export type StreamEvent =
  // Sent to the browser as-is, so it never names the model or routing (that stays server-side)
  | { type: 'meta'; attempt: number; notice?: string }
  | { type: 'chunk'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'title'; title: string }
  // Live web search / image creation: shown while it runs; then the pages used, or the pictures
  // gif: the clip being made is delivered as a GIF (the page then never calls it a video)
  | { type: 'status'; status: 'searching' | 'generating_image' | 'generating_video' | 'thinking' | 'working'; label?: string; gif?: true }
  | { type: 'sources'; sources: WebSource[] }
  | { type: 'images'; images: PublicAttachment[] }
  | { type: 'videos'; videos: PublicAttachment[] }
  // The answer was still cut off at the length limit after the follow-up calls
  | { type: 'truncated' };

const MAX_SOURCES = 6;

/** Plan of the request: Pro only while the paid plan has not lapsed. */
export function userTierOf(user?: Pick<AuthUser, 'plan'> & { email?: string; planExpiresAt?: Date | null }, now = new Date()): UserTier {
  if (!user) return 'guest';
  // Unlimited accounts (QUOTA_UNLIMITED_EMAILS) get Pro whatever their plan
  if (isUnlimitedUser(user)) return 'pro';
  const proActive = user.plan === 'pro' && (!user.planExpiresAt || new Date(user.planExpiresAt) > now);
  return proActive ? 'pro' : 'free';
}

@Injectable()
export class AiService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(AiService.name);
  // Video clips being made in this process (they outlive the request that started them)
  private readonly videoJobs = new Set<Promise<unknown>>();
  // The stream answering each chat right now, in this process (see claimChat)
  private readonly chatStreams = new Map<string, AbortController>();

  /**
   * A new message in a chat stops what is still being made for its previous one (an answer or a
   * picture). The page stops it too, but that stop can be lost on the way when a proxy keeps the
   * connection to this server open. A video is not affected: its clip is made in a job of its
   * own and still saved to the chat. Returns the function that lets go of the chat when done.
   */
  claimChat(conversationId: string | undefined, controller: AbortController): () => void {
    if (!conversationId) return () => undefined;
    this.chatStreams.get(conversationId)?.abort();
    this.chatStreams.set(conversationId, controller);
    return () => {
      if (this.chatStreams.get(conversationId) === controller) this.chatStreams.delete(conversationId);
    };
  }
  private shuttingDown = false;

  /**
   * On SIGTERM (a deploy / restart) new videos are refused and the clips already being made are
   * given up to SHUTDOWN_VIDEO_WAIT_MS (default 4 minutes) to finish and be saved. The container's
   * stop timeout must be longer than this (docker-compose.prod.yml: stop_grace_period).
   */
  async beforeApplicationShutdown() {
    this.shuttingDown = true;
    if (!this.videoJobs.size) return;
    const waitMs = Number(process.env.SHUTDOWN_VIDEO_WAIT_MS) || 240_000;
    this.logger.warn(`Shutting down: waiting up to ${waitMs / 1000}s for ${this.videoJobs.size} video(s) being made`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(this.videoJobs),
      new Promise((r) => (timer = setTimeout(r, waitMs))),
    ]);
    clearTimeout(timer);
    // Any clip still unfinished is marked failed and given back by MaintenanceService after the restart
    if (this.videoJobs.size) this.logger.warn(`${this.videoJobs.size} video(s) did not finish before shutdown`);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: LlmRouterService,
    private readonly gateway: LlmGatewayService,
    private readonly tracker: UsageTrackerService,
    private readonly registry: ModelRegistryService,
    private readonly client: OpenRouterClient,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
    private readonly quota: QuotaService,
    private readonly memory: ConversationMemoryService,
    private readonly userMemory: UserMemoryService,
    private readonly attachments: AttachmentsService,
    private readonly images: ImageGenerationService,
    private readonly videos: VideoGenerationService,
    private readonly projects: ProjectsService,
    // Quality check + cost-limited retry around the video models; without it, clips are made directly
    @Optional() private readonly videoIntelligence?: VideoIntelligenceService,
    // Checks each picture against the request before it is shown, with one corrected retry
    @Optional() private readonly imageCheck?: ImageCheckService,
  ) { }

  getAvailableModels() {
    return [
      { id: AUTO_MODEL, name: 'Auto', description: 'Picks the most cost-effective model for each message', tier: 'auto' },
      ...this.registry
        .getModels()
        .filter((m) => m.available)
        .map((m) => ({
          id: m.id,
          name: m.displayName,
          family: m.family,
          tier: m.tier,
          contextWindow: m.contextWindow,
          pricing: { inputPerMTok: m.pricing.inputPerMTok, outputPerMTok: m.pricing.outputPerMTok, source: m.pricing.source },
        })),
    ];
  }

  private heuristicTitle(clean: string) {
    const stripped = clean
      .replace(/^(can you please |can you |could you |please |how to |what is |explain |tell me about )/i, '')
      // "create an image of a red panda…" → "A red panda…"
      .replace(
        /^(?:generate|create|make|draw|design|paint|give me|show me)\s+(?:me\s+)?(?:an?\s+|one\s+|ek\s+)?(?:\d+\s*(?:s|sec|secs|second|seconds)\s+)?(?:image|picture|photo|pic|illustration|drawing|painting|logo|poster|video|clip|reel|gif|animation)\s*(?:(?:of|for|about|on)\b\s*)?/i,
        '',
      )
      // "10 second", "for 5 sec": a length alone names no topic
      .replace(/^(?:of\s+|for\s+)?\d+\s*(?:s|sec|secs|second|seconds)\b\s*/i, '')
      .trim();
    if (!stripped) {
      const kind = /\b(?:video|clip|reel|animation)\b/i.test(clean) ? 'Video' : /\bgif\b/i.test(clean) ? 'GIF' : /\b(?:image|picture|photo|pic|logo|poster|drawing|painting|illustration)\b/i.test(clean) ? 'Image' : '';
      return kind ? `New ${kind} Request` : DEFAULT_TITLE;
    }
    const firstWords = stripped.split(/\s+/).slice(0, 4).join(' ');
    const fallback = firstWords.charAt(0).toUpperCase() + firstWords.slice(1);
    return fallback.length > 30 ? fallback.slice(0, 30) + '...' : fallback || DEFAULT_TITLE;
  }

  /** Conversation title. Uses one tiny call to the cheapest model unless TITLE_STRATEGY=heuristic. */
  /**
   * "Enhance prompt": rewrites what the user typed into a clearer, more specific request, in the
   * same language. One small call to a strong, cheap model; nothing is stored.
   */
  async enhancePrompt(
    text: string,
    history: { role: string; content: string }[] = [],
    mode?: 'image',
  ): Promise<{ prompt: string }> {
    const original = text.trim();
    if (!this.client.isConfigured()) throw new ServiceUnavailableException('This is not available right now.');
    // The last few turns let "iska plan do" / "make it shorter" become a complete request
    const context = history
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 600)}`)
      .join('\n');
    try {
      const res = await this.client.complete({
        requestId: `${randomUUID()}:enhance`,
        model: process.env.ENHANCE_MODEL || (this.routingConfig.freeMode ? this.routingConfig.classifier.llmModel : 'anthropic/claude-haiku-5.5'),
        maxTokens: 400,
        temperature: 0.3,
        timeoutMs: 20_000,
        messages: [
          { role: 'system', content: ENHANCE_GUIDE + (mode === 'image' ? ENHANCE_IMAGE_NOTE : '') },
          {
            role: 'user',
            content:
              (context ? `Recent conversation (for context only):\n${context}\n\n` : '') +
              `Draft prompt to improve:\n${original.slice(0, 4000)}`,
          },
        ],
      });
      const prompt = res.content
        .trim()
        .replace(/^(improved|enhanced|rewritten)?\s*prompt\s*:\s*/i, '')
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .trim();
      if (!prompt || findLeak(prompt) !== -1) {
        this.logger.warn(
          `Enhancer returned ${!prompt ? 'nothing' : 'text blocked by the identity guard'}; kept the original (raw: ${JSON.stringify(res.content.slice(0, 200))})`,
        );
        return { prompt: original };
      }
      if (prompt.toLowerCase() === original.toLowerCase()) {
        this.logger.warn(`Enhancer returned the prompt unchanged (model ${res.servedModel})`);
      }
      return { prompt };
    } catch (err) {
      this.logger.warn(`Could not enhance prompt: ${(err as Error).message}`);
      throw new ServiceUnavailableException("Couldn't enhance the prompt right now. Please try again.");
    }
  }

  async generateSmartTitle(promptText: string, requestId: string = randomUUID()): Promise<string> {
    const clean = promptText.trim();
    if (!clean) return DEFAULT_TITLE;

    if (isGreeting(clean)) return GREETING_TITLE;

    // Free mode keeps the tiny daily free quota for real answers
    const useLlm = process.env.TITLE_STRATEGY !== 'heuristic' && !this.routingConfig.freeMode;
    if (useLlm && this.client.isConfigured()) {
      try {
        const res = await this.client.complete({
          requestId: `${requestId}:title`,
          model: process.env.TITLE_MODEL || this.routingConfig.classifier.llmModel,
          maxTokens: 20,
          temperature: 0.3,
          timeoutMs: 5000,
          messages: [
            {
              role: 'system',
              content:
                'Write a short title (2 to 5 words, Title Case, in English) naming the topic of this chat message, ' +
                'like a chat-history entry in ChatGPT. The message may be in Hindi or Hinglish; the title is still English. ' +
                'No quotation marks, markdown, emojis, trailing punctuation, or words like "Title:". Output only the title.',
            },
            { role: 'user', content: clean.slice(0, 600) },
          ],
        });
        const title = res.content.trim().replace(/^["']|["']$/g, '').replace(/[#*.]/g, '').trim();
        if (title.length >= 2 && title.length <= 40) return title;
      } catch (err: any) {
        this.logger.warn(`Could not generate AI title: ${err.message}`);
      }
    }
    return this.heuristicTitle(clean);
  }

  private toHttpError(error: unknown): HttpException {
    if (error instanceof HttpException) return error;
    if (error instanceof RoutingError) {
      return error.kind === 'over_budget'
        ? new HttpException(error.message, HttpStatus.PAYMENT_REQUIRED)
        : new ServiceUnavailableException(error.message);
    }
    if (error instanceof GenerationError) {
      switch (error.cause.kind) {
        case 'rate_limited':
          return new HttpException('AI service is busy right now. Please try again in a moment.', HttpStatus.TOO_MANY_REQUESTS);
        case 'context_length':
          return new PayloadTooLargeException('This conversation is too long for the model. Please start a new chat.');
        case 'auth':
          this.logger.error(`OpenRouter auth/billing error: ${error.message}`);
          return new ServiceUnavailableException('AI service is temporarily unavailable. Please try again.');
        default:
          return new ServiceUnavailableException('AI service is temporarily unavailable. Please try again.');
      }
    }
    this.logger.error(`Unexpected AI error: ${(error as Error)?.message}`, (error as Error)?.stack);
    return new ServiceUnavailableException('AI service is temporarily unavailable. Please try again.');
  }

  /**
   * Validates the request, runs the 4-layer router (before anything is generated), and —
   * for logged-in users — verifies conversation ownership and stores the user message.
   */
  async prepareChat(
    dto: ChatRequestDto,
    user?: AuthUser,
    clientIp?: string,
    loadedMemories?: MemoryItem[],
    extraNotes: string[] = [],
    // Said as it is, no model called ("image or video?")
    fixedReply?: string,
  ): Promise<PreparedChat> {
    if (!this.gateway.isConfigured()) {
      throw new ServiceUnavailableException('AI service is not configured');
    }

    const sent: TurnWithFiles[] =
      dto.messages && dto.messages.length > 0
        ? dto.messages.map((m) => ({
          role: m.role,
          content: m.content ?? '',
          attachmentIds: m.role === 'user' && m.attachmentIds?.length ? m.attachmentIds : undefined,
        }))
        : dto.prompt?.trim()
          ? [{ role: 'user', content: dto.prompt }]
          : [];
    // The model (and the router) get the latest messages, with Leo's older replies shortened; older
    // messages reach it through the chat's running summary. Sudoku checks still look further back
    const turns = trimHistory(sent);
    const history: ChatMessage[] = turns.map(({ role, content }) => ({ role, content }));
    const sentHistory: ChatMessage[] = sent.map(({ role, content }) => ({ role, content }));
    // Nothing was cut from the start of the chat: the next request will start the same way
    const wholeChat = sent.length - 1 <= CLIENT_HISTORY_WINDOW;

    const lastMessage = history[history.length - 1];
    const lastAttachmentIds = turns[turns.length - 1]?.attachmentIds ?? [];
    if (!lastMessage || lastMessage.role !== 'user' || (!lastMessage.content.trim() && !lastAttachmentIds.length)) {
      throw new BadRequestException('A user message is required');
    }

    // Uploaded files are for logged-in users; their own files only
    const allAttachmentIds = sent.flatMap((t) => t.attachmentIds ?? []);
    if (allAttachmentIds.length && !user) throw new ForbiddenException('Please log in to attach files.');
    const files = user && allAttachmentIds.length ? await this.attachments.findOwned(user.id, allAttachmentIds) : undefined;
    // "hi", "kese ho", "thanks": a short prompt and only the greeting itself (no earlier turns, chat
    // summary, web search or notes). The full prompt alone cost ~1,400 input tokens for a "hi" (Dec 2026)
    const greeting = !lastAttachmentIds.length && isGreeting(lastMessage.content);
    // A message that is only a file still needs words for the title, memory and search rules
    const promptText =
      lastMessage.content.trim() || `About the attached file: ${lastAttachmentIds.map((id) => files?.get(id)?.name).join(', ')}`;

    const requestId = randomUUID();
    const userTier = userTierOf(user);
    const track: TrackContext = { requestId, userId: user?.id, conversationId: dto.conversationId, userTier };
    // A photo of a Sudoku: its grid is read now (alongside the checks and routing below) and solved
    // exactly before the answer, instead of leaving the model to read and solve it itself
    const sudokuPicture = this.readSudokuPicture(files, sent, sentHistory, requestId);

    // Daily message limit (guests by IP, users by account) and Pro's monthly budget
    const quotaSubject: QuotaSubject = { tier: userTier, userId: user?.id, ip: clientIp, unlimited: isUnlimitedUser(user) };
    // Whether a live web search is still allowed today: only needed after routing, asked now
    const searchAllowed = this.quota.canSearch(quotaSubject).catch(() => false);
    // The limit check, the project this chat is in (its instructions and files count towards the
    // model's context) and what Leo remembers about the user: separate lookups, run at once
    const [quota, project, memories] = await Promise.all([
      this.quota.check(quotaSubject),
      user ? this.projects.contextFor(user.id, dto.conversationId, dto.projectId) : Promise.resolve(undefined),
      user ? (loadedMemories ? Promise.resolve(loadedMemories) : this.userMemory.list(user.id)) : Promise.resolve([]),
    ]);

    // Documents become text; images and PDFs become content parts (vision / file parser)
    const modelInput: ModelInput | undefined = files && !greeting ? await this.attachments.buildModelInput(turns, files) : undefined;

    // Layers 1-4: decide which model answers BEFORE generating anything
    let decision: RoutingDecision;
    try {
      decision = await this.router.route({
        requestId,
        messages: greeting
          ? [{ role: 'user', content: lastMessage.content }]
          : (modelInput?.routerMessages ?? history.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))),
        systemPromptTokens: greeting ? GREETING_PROMPT_TOKENS : SYSTEM_PROMPT_TOKENS,
        userTier: quota.routingTier,
        pinnedModelId: dto.model && dto.model !== AUTO_MODEL ? dto.model : undefined,
        requiresVision: modelInput?.requiresVision,
        filesInLatestMessage: lastAttachmentIds.length > 0,
        extraInputTokens: (modelInput?.extraInputTokens ?? 0) + (project?.tokens ?? 0) || undefined,
        sessionId: dto.conversationId ?? requestId,
      });
    } catch (err) {
      if (err instanceof RoutingError) this.tracker.record(track, null, { status: 'rejected', errorKind: err.kind });
      throw this.toHttpError(err);
    }
    if (quota.notice && !decision.notice) decision.notice = quota.notice;

    const prepared: PreparedChat = {
      temperature: dto.temperature,
      messages: [],
      decision,
      track,
      userText: promptText,
      fixedReply: fixedReply ?? (isIdentityQuestion(lastMessage.content) ? identityReply(lastMessage.content) : undefined),
      replyId: randomUUID(),
      quotaSubject,
    };
    // Besides the chat, the model gets context that lasts (memory, project) and notes for this
    // message only. Today's date and time, so "what's the time / date / day" never needs a guess
    const context: ChatMessage[] = [];
    const notes: string[] = [currentDateLine(dto.timeZone), ...extraNotes];

    // A presentation, or a change to the one in this chat: its own format, model and photos
    if (!greeting && !prepared.fixedReply && wantsSlides(lastMessage.content, sentHistory.slice(0, -1))) {
      const deck = await this.deckInChat(history, sentHistory, user?.id, dto.conversationId);
      if (deck?.note) notes.push(deck.note);
      prepared.slides = { userId: dto.conversationId ? user?.id : undefined, photos: readyPhotos(deck ? [deck.text] : []) };
    }

    // Long-term memory (all chats): what Leo knows about this user, e.g. the name they want to be called
    if (user) {
      // A greeting only needs what to call the user ("Hi Asha!"), not everything Leo remembers.
      // The name only where it's wanted: a greeting, the first reply of a new chat, or a question about
      // their name or what Leo remembers. Mid-chat Leo said it in almost every reply (26 Dec 2026)
      const firstReply = !sent.some((t) => t.role === 'assistant');
      const remembered = this.userMemory.contextMessage(
        greeting ? nameMemories(memories) : firstReply || asksAboutThem(lastMessage.content) ? memories : withoutNameMemories(memories),
      );
      if (remembered) context.push(remembered);
      // "Call me buddy", "I'm a teacher", "forget that": update the memory in the background
      if (lastMessage.content.trim()) this.userMemory.learnInBackground(user.id, lastMessage.content);
    }

    // A chat inside a project: the project's instructions and files, before the conversation
    if (project?.message) context.push(project.message);

    // A Sudoku in the recent chat: solved exactly here, so the model presents a correct grid
    // instead of guessing one (models put a digit twice in a row, then apologise in a loop)
    // Safety net: a Sudoku picture that could not be read or solved automatically gets high reasoning to fix & solve directly
    const picture = await sudokuPicture;
    const pictureUnsolved = !!picture.grid && sudokuReadScore(picture.grid) === 0;
    const sudoku = greeting ? null : (sudokuNote(sentHistory, picture.grid) ?? (picture.unreadable ? SUDOKU_UNREAD_NOTE : null));
    if (sudoku) this.upgradeSudokuDecision(decision, picture.unreadable || pictureUnsolved);
    // How the picture read went, in the request log (admin), so a failure is never a guess again
    if (picture.outcome) decision.reason = `${decision.reason} | sudoku picture: ${picture.outcome}`.slice(0, 2000);
    if (sudoku) notes.push(sudoku);
    prepared.progressLabel = progressLabel({
      sudoku: !!sudoku,
      slides: !!prepared.slides,
      files: lastAttachmentIds.map((id) => files?.get(id)?.kind),
      taskType: decision.classification.taskType,
    });

    // News, prices, scores, weather, "latest ...": answer from a live web search (daily allowance)
    // Decided by the keyword rules or by the decider model that read the prompt
    const wantsSearch =
      needsWebSearch(promptText, decision.classification.taskType) || !!decision.classification.needsWebSearch;
    // A verified Sudoku answer, or a message that is only a file: the answer is in the chat, not on
    // the web (a Sudoku photo sent alone was answered with search results about image tools, Dec 2026)
    // A greeting needs no search either
    const answerIsHere = greeting || !!sudoku || (!lastMessage.content.trim() && lastAttachmentIds.length > 0);
    if (answerIsHere) {
      // no web search
    } else if (!prepared.fixedReply && wantsSearch) {
      if (await searchAllowed) {
        decision.webSearch = true;
        decision.webSearchMultiPart = isMultiPart(lastMessage.content);
        notes.push(WEB_ANSWER_GUIDE);
        // Search answers are research: let the model in the plan that is best at research write
        // it (never a free one, they stall on long pages), cheaper ones stay as backups.
        // The Auto Router already picks per prompt, so it stays first; so does a model chosen from
        // the matched prompt types (their percentages already favour research models).
        // Premium models only for complex research: for the rest the results carry the answer, and
        // Claude Sonnet cost ~10x Claude Haiku per search answer (Dec 2026)
        const paid = [decision.selected, ...decision.fallbacks].filter((c) => !isFreeModel(c.model.id));
        if (paid.length && !decision.selected.model.autoRouter && !decision.promptTypes) {
          const research = (c: (typeof paid)[number]) => c.model.quality.research;
          const affordable = decision.classification.complexity === 'high' ? paid : paid.filter((c) => c.model.tier !== 'premium');
          const best = [...(affordable.length ? affordable : paid)].sort((a, b) => research(b) - research(a) || a.estimatedCostUsd - b.estimatedCostUsd)[0];
          decision.selected = best;
          decision.fallbacks = paid.filter((c) => c !== best);
        }
        await this.quota.consumeSearch(quotaSubject);
      } else {
        decision.notice ??= "Today's live web searches are used up, so this answer is from what Leo already knows.";
        notes.push(WEB_UNAVAILABLE_GUIDE);
      }
    } else if (!prepared.fixedReply && decision.classification.taskType !== 'casual') {
      // Everything else: the model decides itself whether the question needs current information
      // (no keyword list can cover every way people ask). Counted only when it actually searches.
      if (await searchAllowed) {
        decision.webSearchOnDemand = true;
        notes.push(WEB_ON_DEMAND_GUIDE);
      } else {
        notes.push(WEB_UNAVAILABLE_GUIDE);
      }
    }

    // After the search choice above, which may put another model first
    if (prepared.slides && (!dto.model || dto.model === AUTO_MODEL)) this.useSlidesModel(decision);

    // The system prompt: the shared part, then the coding / files / maths rules this message needs
    const prompt = greeting
      ? { core: GREETING_SYSTEM_PROMPT }
      : systemPromptParts({
          taskType: decision.classification.taskType,
          text: promptText,
          history,
          sudoku: !!sudoku,
          hasFiles: !!modelInput,
          slides: !!prepared.slides,
        });
    const assemble = (summary?: ChatMessage) =>
      assembleChatMessages({
        prompt,
        context,
        summary,
        turns: greeting ? [lastMessage] : (modelInput?.messages ?? history),
        notes,
        // A forced search keeps its notes in the instructions: the web plugin may search for the latest message's text
        notesInInstructions: !!decision.webSearch,
        cacheTurns: wholeChat && !greeting,
      });

    if (!user || !dto.conversationId) {
      await this.quota.consume(quotaSubject);
      prepared.messages = assemble();
      return prepared;
    }

    const saved = await this.saveUserTurn({
      dto,
      userId: user.id,
      conversationId: dto.conversationId,
      quotaSubject,
      content: lastMessage.content,
      attachmentIds: lastAttachmentIds,
      promptText,
      requestId,
      modelId: decision.selected.model.id,
      // About Leo itself: a fixed name, never one a model makes up ("AI Language Model")
      fixedTitle: prepared.fixedReply || asksAboutLeo(promptText) ? ABOUT_TITLE : undefined,
    });
    prepared.conversationId = dto.conversationId;
    prepared.titlePromise = saved.titlePromise;

    // Older parts of a long chat reach the model through its running summary
    prepared.messages = assemble(greeting ? undefined : this.memory.contextMessage(saved.summary));
    return prepared;
  }
  /**
   * The Sudoku in the picture attached to the latest message, read by a vision model, when the
   * message is about a Sudoku. Null otherwise or when it can't be read (never throws).
   */
  private async readSudokuPicture(
    files: Map<string, Attachment> | undefined,
    turns: TurnWithFiles[],
    history: ChatMessage[],
    requestId: string,
  ): Promise<{ grid: SudokuGrid | null; unreadable: boolean; outcome?: string }> {
    const none = { grid: null, unreadable: false };
    if (!files?.size || !this.client.isConfigured()) return none;
    const imageOf = (t?: TurnWithFiles) => (t?.attachmentIds ?? []).map((id) => files.get(id)).find((f) => f?.kind === 'image');
    let image = imageOf(turns.at(-1));
    if (image) {
      if (!wantsSudokuFromPicture(history, true)) return none;
    } else {
      // A follow-up about a Sudoku whose grid is only in a picture sent earlier ("ok give me final
      // solve sudoku"): read that picture again, unless the grid is already in the chat's text
      if (!wantsSudokuFromPicture(history, false) || hasSudokuInText(history)) return none;
      image = turns.slice(-RECENT_SUDOKU_TURNS).reverse().map(imageOf).find(Boolean);
      if (!image) return none;
    }
    let url: string | undefined;
    try {
      [url] = await this.attachments.imageDataUrls([image]);
    } catch (err) {
      this.logger.warn(`[${requestId}] Loading the Sudoku picture failed: ${(err as Error).message}`);
    }
    if (!url) return { grid: null, unreadable: true, outcome: 'could not load the picture' };

    // Two vision models read it at once and the first whole grid wins: one model alone stalled on
    // the picture, the read timed out, and the answer was a made-up grid (Dec 2026)
    const models = [
      ...new Set([process.env.SUDOKU_VISION_MODEL, ...(process.env.SUDOKU_VISION_MODELS ?? SUDOKU_VISION_MODELS).split(',')].map((m) => m?.trim()).filter(Boolean)),
    ] as string[];
    let notSudoku = 0;
    const read = async (model: string): Promise<{ grid: SudokuGrid; model: string }> => {
      const started = Date.now();
      try {
        return { grid: await readWith(model), model };
      } catch (err) {
        throw new Error(`${model} after ${Math.round((Date.now() - started) / 1000)}s: ${(err as Error).message}`);
      }
    };
    const recheckModel = (process.env.SUDOKU_RECHECK_MODEL || SUDOKU_RECHECK_MODEL).trim();
    const readWith = async (model: string, recheck?: SudokuGrid | true): Promise<SudokuGrid> => {
      const catalog = MODEL_CATALOG.find((m) => m.id === model);
      const res = await this.client.complete({
        requestId: `${requestId}:sudoku-picture`,
        model,
        maxTokens: recheck ? 6000 : 1200,
        temperature: 0,
        jsonMode: true,
        // Copying digits needs no thinking; thinking made the first pass slow enough to time out. A
        // re-check after a misread or failed first read gets medium thinking to catch shifted columns
        ...(catalog?.reasoning
          ? { reasoningEffort: recheck ? ('medium' as const) : catalog.reasoningAlwaysOn ? ('low' as const) : ('none' as const) }
          : {}),
        timeoutMs: recheck ? SUDOKU_RECHECK_TIMEOUT_MS : SUDOKU_READ_TIMEOUT_MS,
        messages: [
          { role: 'system', content: recheck ? sudokuRecheckPrompt(recheck === true ? undefined : recheck) : SUDOKU_PICTURE_PROMPT },
          { role: 'user', content: [{ type: 'text', text: 'Read this Sudoku.' }, { type: 'image_url', image_url: { url } }] },
        ],
      });
      const grid = gridFromPictureReply(res.content);
      if (grid) return grid;
      if (!recheck && /"rows"\s*:\s*\[\s*\]/.test(res.content)) notSudoku++;
      throw new Error(`no grid in the reply: ${JSON.stringify(res.content.slice(0, 200))}`);
    };

    // The models read at once. A read with exactly one solution is used as soon as it arrives;
    // otherwise the best read once all are in. The first grid used to win even when it broke the
    // rules: a misread ("column 6 has two 8s") beat the correct read by arriving first (Dec 2026)
    const reads: { grid: SudokuGrid; model: string; score: 0 | 1 | 2 }[] = [];
    const errors: string[] = [];
    await new Promise<void>((done) => {
      let pending = models.length;
      for (const model of models) {
        read(model)
          .then(
            (r) => {
              const score = sudokuReadScore(r.grid);
              reads.push({ ...r, score });
              if (score === 2) done();
            },
            (err: Error) => {
              errors.push(err.message);
            },
          )
          .finally(() => {
            if (--pending === 0) done();
          });
      }
    });
    // Highest score first; among equals, the one that arrived first
    const best = [...reads].sort((a, b) => b.score - a.score)[0];
    if (best && best.score > 0) return { grid: best.grid, unreadable: false, outcome: `read by ${best.model}` };

    // Every model saw no Sudoku in it: another picture, answered normally
    if (!best && notSudoku >= models.length) {
      this.logger.warn(`[${requestId}] Could not read a Sudoku from the picture: ${errors.join(' ; ')}`);
      return { grid: null, unreadable: false, outcome: 'not a Sudoku' };
    }

    // Either every first read failed to produce a valid 9x9 grid, or every read broke the rules:
    // give the stronger re-check model one careful read before giving up
    if (!best) {
      this.logger.warn(`[${requestId}] First Sudoku reads returned no valid grid (${errors.join(' ; ')}); trying ${recheckModel}`);
    } else {
      this.logger.warn(`[${requestId}] Sudoku read by ${best.model} breaks the rules; re-reading with ${recheckModel}`);
    }
    try {
      const grid = await readWith(recheckModel, best ? best.grid : true);
      if (sudokuReadScore(grid) > 0) {
        return {
          grid,
          unreadable: false,
          outcome: `re-read by ${recheckModel} (${best ? 'first read broke the rules' : 'first reads returned no valid grid'})`,
        };
      }
      if (!best) return { grid, unreadable: false, outcome: `read by ${recheckModel}, breaks the rules` };
    } catch (err) {
      const msg = (err as Error).message;
      this.logger.warn(`[${requestId}] Sudoku re-read by ${recheckModel} failed: ${msg}`);
      if (!best) {
        const reasons = [...errors, `${recheckModel}: ${msg}`].join(' ; ');
        return { grid: null, unreadable: true, outcome: `unreadable (${reasons})` };
      }
    }
    // Still wrong: the note shows the grid as read and asks the user to check the clashing digits
    return { grid: best!.grid, unreadable: false, outcome: `read by ${best!.model}, breaks the rules` };
  }

  /**
   * Ensures any Sudoku answer is handled by a strong multimodal logic model instead of an
   * economy model, and never stays classified as low complexity.
   */
  private upgradeSudokuDecision(decision: RoutingDecision, unreadable: boolean) {
    const c = decision.classification;
    if (unreadable) c.complexity = 'high';
    else if (c.complexity === 'low') c.complexity = 'medium';

    const preferred = ['anthropic/claude-sonnet-5.5', 'openai/gpt-5-mini', 'moonshotai/kimi-k2.6'];
    const pool = this.registry.getModels().filter((m) => m.available && m.multimodal && c.estimatedInputTokens <= m.contextWindow * 0.9);
    const chosen = preferred.map((id) => pool.find((m) => m.id === id)).find(Boolean);
    if (chosen && chosen.id !== decision.selected.model.id) {
      const prev = decision.selected;
      const promoted: CandidateModel = decision.fallbacks.find((f) => f.model.id === chosen.id) ?? {
        model: chosen,
        taskQuality: chosen.quality.logical ?? 9,
        estimatedInputTokens: prev.estimatedInputTokens,
        estimatedOutputTokens: prev.estimatedOutputTokens,
        estimatedCostUsd: prev.estimatedCostUsd,
        pricingSource: chosen.pricing.source,
      };
      decision.fallbacks = [prev, ...decision.fallbacks].filter(
        (f, i, arr) => f.model.id !== promoted.model.id && arr.findIndex((x) => x.model.id === f.model.id) === i,
      );
      decision.selected = promoted;
    }
    if (unreadable) {
      decision.reasoningEffort = 'high';
      decision.showThinking = true;
      const stronger = decision.fallbacks.filter((f) => f.model.id !== 'google/gemini-2.5-flash-lite');
      if (stronger.length) decision.fallbacks = stronger;
    }
  }

  /**
   * The deck a message about slides may change: from the chat the model sees, or, when that copy was
   * shortened (an older reply), whole from the database with a note that carries it.
   */
  private async deckInChat(
    history: ChatMessage[],
    sent: ChatMessage[],
    userId?: string,
    conversationId?: string,
  ): Promise<{ text: string; note?: string } | undefined> {
    const seen = latestDeck(history);
    if (seen?.whole) return { text: seen.deck };
    let deck = latestDeck(sent);
    // Shortened or no longer sent by the page. Without a deck in the chat, nothing to look up
    if (!deck?.whole && (deck || seen) && userId && conversationId) {
      const saved = await this.prisma.message
        .findFirst({ where: { conversationId, conversation: { userId }, role: 'assistant', content: { contains: '```pptx' } }, orderBy: { createdAt: 'desc' }, select: { content: true } })
        .catch(() => null);
      deck = (saved && latestDeck([{ role: 'assistant', content: saved.content }])) ?? deck;
    }
    const text = (deck ?? seen)?.deck;
    return text === undefined ? undefined : { text, note: currentDeckNote(text) };
  }

  /**
   * Presentations are written and laid out by one strong model (SLIDES_MODEL) whatever the plan and
   * the router's pick, which stays as the backup: the pick changed from message to message, and the
   * cheap ones answered "design achha karo" with design tips written on the slides (21 Dec 2026).
   */
  private useSlidesModel(decision: RoutingDecision) {
    if (this.routingConfig.freeMode) return;
    const id = process.env.SLIDES_MODEL || SLIDES_MODEL;
    const c = decision.classification;
    const model = this.registry.getModels().find((m) => m.id === id && m.available && c.estimatedInputTokens <= m.contextWindow * 0.9);
    if (!model) return;
    const prev = decision.selected;
    // About 350 tokens a slide, plus some thinking about the story
    const outputTokens = 4500;
    decision.selected = {
      model,
      taskQuality: model.quality.writing ?? 9,
      estimatedInputTokens: prev.estimatedInputTokens,
      estimatedOutputTokens: outputTokens,
      estimatedCostUsd: this.registry.computeCost(model, prev.estimatedInputTokens ?? 0, outputTokens),
      pricingSource: model.pricing.source,
    };
    decision.fallbacks = [prev, ...decision.fallbacks].filter((f, i, all) => f.model.id !== id && all.findIndex((x) => x.model.id === f.model.id) === i);
    decision.maxOutputTokens = 16_000;
    decision.reasoningEffort = 'low';
    // The matched prompt type stays in the log, but it didn't choose the model
    decision.promptTypes = undefined;
    decision.reason = `slides: ${id} | ${decision.reason}`.slice(0, 2000);
  }

  /**
   * One photo for a slide, saved under the id its slide already carries. Counts as one of today's
   * pictures; when those are used up, or it fails, the slide is drawn without a photo.
   */
  private async makeSlidePhoto(prepared: PreparedChat, userId: string, id: string, description: string, signal: AbortSignal): Promise<boolean> {
    const track = { ...prepared.track, requestId: randomUUID() };
    const model = process.env.SLIDES_PHOTO_MODEL || SLIDES_PHOTO_MODEL;
    const startedAt = Date.now();
    const usage = { style: 'photo', method: 'rules' as const, candidates: [model], estCostUsd: 0.04, fallbackCount: 0 };
    let mediaKey: string | undefined;
    try {
      mediaKey = await this.quota.reserveMedia(prepared.quotaSubject, 'image');
      const plan: ImagePlan = {
        style: 'photo',
        // Photos fill one side of the slide, from top to bottom
        aspectRatio: '3:4',
        prompt: `${description}. A genuine, realistic photograph for a presentation slide: natural light, one clear subject, calm uncluttered background. No text, letters, logos or watermarks anywhere.`,
        reply: '',
        blocked: false,
        method: 'rules',
        modelId: model,
        rankedModelIds: [model],
      };
      const image = await this.images.generate(plan, track.userTier, [], signal);
      await this.attachments.createGenerated(userId, image.data, image.mediaType, `leo-slide-${new Date().toISOString().slice(0, 10)}`, description, { id, kind: SLIDE_PHOTO_KIND });
      this.tracker.recordImage(track, { ...usage, finalModel: image.model.id, reason: `slide photo: ${image.model.name}`, costUsd: image.costUsd, latencyMs: Date.now() - startedAt, status: 'success', fallbackCount: image.fallbackCount });
      return true;
    } catch (err) {
      const reason = `slide photo: ${(err as Error).message}`.slice(0, 300);
      this.logger.warn(`[${prepared.track.requestId}] ${reason}`);
      // Nothing was asked of an image model when today's pictures were used up
      if (mediaKey) this.tracker.recordImage(track, { ...usage, reason, latencyMs: Date.now() - startedAt, status: signal.aborted ? 'aborted' : 'failed', errorKind: signal.aborted ? 'aborted' : 'image_failed' });
      await this.quota.releaseMedia(mediaKey).catch(() => undefined);
      return false;
    }
  }

  /**
   * Stores the user's message in their chat (creating the chat the first time), counts it against
   * the daily limit, and starts the chat title in the background so the answer isn't delayed.
   */

  private async saveUserTurn(p: {
    dto: ChatRequestDto;
    userId: string;
    conversationId: string;
    quotaSubject: QuotaSubject;
    content: string;
    attachmentIds: string[];
    promptText: string;
    requestId: string;
    modelId: string;
    fixedTitle?: string;
  }): Promise<{ summary: string | null; titlePromise?: Promise<string | undefined> }> {
    const { dto, userId, conversationId } = p;
    // A new chat started inside one of the user's projects is saved in it
    const projectId = dto.projectId ? await this.projects.ownedId(userId, dto.projectId) : undefined;
    // upsert avoids a create race when two requests for a new conversation arrive together
    const conversation = await this.prisma.conversation.upsert({
      where: { id: conversationId },
      create: { id: conversationId, title: DEFAULT_TITLE, model: p.modelId, userId, projectId },
      update: {},
    });

    if (conversation.userId !== userId) {
      throw new NotFoundException('Conversation not found');
    }

    // Counted first: over the daily limit (several sent at once) it throws before anything is saved
    await this.quota.consume(p.quotaSubject);
    const savedUserMessageId = dto.regenerate
      ? await this.prepareRegeneration(conversationId, p.content)
      : (await this.prisma.message.create({ data: { conversationId, role: 'user', content: p.content } })).id;
    // The files now belong to this message, so the chat shows them when reopened
    if (savedUserMessageId) await this.attachments.linkToMessage(userId, p.attachmentIds, savedUserMessageId);

    const needsTitle =
      conversation.title === DEFAULT_TITLE ||
      (conversation.title === GREETING_TITLE && !isGreeting(p.promptText.trim()));
    if (!needsTitle || dto.regenerate) return { summary: conversation.summary };

    const titleSource = p.fixedTitle ? Promise.resolve(p.fixedTitle) : this.generateSmartTitle(p.promptText, p.requestId);
    const titlePromise = titleSource
      .then(async (title) => {
        await this.prisma.conversation.update({
          where: { id: conversationId },
          data: { title },
        });
        return title;
      })
      .catch((err: any) => {
        this.logger.warn(`Could not save conversation title: ${err.message}`);
        return undefined;
      });
    return { summary: conversation.summary, titlePromise };
  }

  /**
   * Entry point for a chat message: a request to create or change a picture goes to image
   * creation, a request for a video to video creation, everything else to a text answer.
   */
  async prepare(dto: ChatRequestDto, user?: AuthUser, clientIp?: string): Promise<Prepared> {
    // Each of these is a round trip to the database and none needs another, so they run at once
    // (one after another they added about a second before every answer)
    const inChat = !!user && !!dto.conversationId;
    const [withMedia, recent, uploads, recentVideo, memories] = await Promise.all([
      this.withGeneratedMedia(dto, user),
      inChat ? this.attachments.latestGeneratedImages(user!.id, dto.conversationId!, RECENT_IMAGE_REPLIES) : Promise.resolve([]),
      inChat ? this.attachments.latestUserImages(user!.id, dto.conversationId!, RECENT_IMAGE_REPLIES) : Promise.resolve([]),
      inChat ? this.attachments.latestGeneratedVideo(user!.id, dto.conversationId!, RECENT_IMAGE_REPLIES, !!dto.regenerate) : Promise.resolve(undefined),
      user ? this.userMemory.list(user.id).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    dto = withMedia;
    const media = await this.mediaRequest(dto, user, { recent, uploads, recentVideo, memories });
    // A scene with no picture or video named: Leo asks which one, and makes it from the answer
    if (media === 'ask') return await this.prepareChat(dto, user, clientIp, memories, [], mediaChoiceQuestion(lastUserText(dto)));
    if (media) {
      // Short follow-ups are matched with what they continue; the user's saved preferences reach the planner
      media.subject = followUpSubject(dto.messages ?? [], recent);
      media.memories = (memories ?? []).map((m) => m.content);
    }
    if (media?.kind === 'video') return await this.prepareVideo(dto, user, clientIp, media);
    // "Correct this and give the image": Leo works out the answer first (text, careful thinking),
    // then the picture is drawn from it. Straight to the image model, the user's own mistakes were
    // only tidied up and nobody worked out the right answer (15 Dec 2026)
    if (media && user && (await this.images.solveFirst(lastUserText(dto), recentContext(dto.messages ?? []), randomUUID()))) {
      const chat = await this.prepareChat(dto, user, clientIp, memories, [SOLVE_THEN_DRAW_NOTE]);
      chat.thenImage = { request: media, userId: user.id };
      return chat;
    }
    if (media) return await this.prepareImage(dto, user, clientIp, media);
    return await this.prepareChat(dto, user, clientIp, memories);
  }

  /** Adds a note to Leo's earlier replies that carried a picture / video / GIF (see withMediaNotes). */
  private async withGeneratedMedia(dto: ChatRequestDto, user?: AuthUser): Promise<ChatRequestDto> {
    if (!user || !dto.conversationId || !dto.messages?.some((m) => m.role === 'assistant')) return dto;
    try {
      const replies = await this.attachments.generatedReplies(user.id, dto.conversationId);
      if (!replies.length) return dto;
      return Object.assign(Object.create(Object.getPrototypeOf(dto)), dto, { messages: withMediaNotes(dto.messages, replies) });
    } catch (err) {
      this.logger.warn(`Could not look up Leo's pictures and videos in this chat: ${(err as Error).message}`);
      return dto;
    }
  }

  /**
   * Whether this message asks for a picture or a video: the "Create image" / "Create video" modes,
   * words like "make an image of…" / "ek reel bana do", a change to a picture attached now or just
   * created ("make it darker"), or, for wording the rules don't know, a small model's decision.
   */
  private async mediaRequest(
    dto: ChatRequestDto,
    user: AuthUser | undefined,
    loaded: { recent: Attachment[]; uploads?: Attachment[]; recentVideo?: Attachment; memories?: MemoryItem[] },
  ): Promise<ImageRequest | 'ask' | null> {
    const last = dto.messages?.at(-1) ?? (dto.prompt ? { role: 'user' as const, content: dto.prompt } : undefined);
    if (!last || last.role !== 'user') return null;
    const text = last.content ?? '';
    const attached = last.attachmentIds ?? [];
    // Leo's pictures in its last few replies (to change, animate or turn into a GIF), and Leo's
    // video when it is the newest thing Leo made (a follow-up to it is about a video)
    const { recent, recentVideo } = loaded;
    // A picture the user attached to an earlier message counts only when this one is about a
    // picture or a video: after a screenshot of code, "change it to Python" stays a text answer
    const uploads = loaded.uploads?.length && (mentionsPictures(text) || mentionsVideo(text)) ? loaded.uploads : [];
    // The picture a change / animation starts from: one attached now, else the newest in the chat,
    // Leo's or the user's (a photo asking for a fix, then "give edit image": only Leo's pictures
    // were looked at, so an unrelated picture was drawn instead, 15 Dec 2026)
    const pictures = newestPictures(recent, uploads);
    // The quick intent check reads the last few turns; the planners read more of the chat
    const intentContext = withVideoNote(withPictureNote(recentContext(dto.messages ?? []), recent), recentVideo);
    const context = withVideoNote(withPictureNote(conversationContext(dto.messages ?? []), recent), recentVideo);
    const fromPicture = (pick: boolean) => (pick && !attached.length ? pictures : []);
    // Leo's clip when it is the newest thing to talk about: no file attached now, no newer picture,
    // no picture named. "isko", "this" and a change then mean that clip, not an older picture
    const time = (f?: { createdAt?: Date | string | null }) => (f?.createdAt ? new Date(f.createdAt).getTime() : 0);
    const newerPicture = !!recentVideo && pictures.some((p) => time(p) > time(recentVideo));
    // "the video which u have created usmein …", "is video mein …": that clip is meant even when Leo
    // made a picture after it, unless a photo is named too (22 Dec 2026: the newer picture was changed)
    const namesClip = namesVideo(text) && !NAMES_PHOTO.test(text);
    // "dono ki shirt pe T logo add krdo" right after Leo's clip: a logo, text or print put into the clip
    // is a change to it, not a new picture (22 Dec 2026: it became a still image twice). "ek logo bana
    // do" stays a picture
    const addsToClip = !attached.length && previousVideoUse(text) === 'edit' && !isImageRequest(text) && !NAMES_PHOTO.test(text);
    const clip =
      recentVideo?.mimeType.startsWith('video/') && !attached.length && (!STILL_PICTURE.test(text) || addsToClip) && (!newerPicture || namesClip)
        ? recentVideo
        : undefined;
    // A photo sent right after Leo's clip may be a face to put into it ("is face ko video wali ladki ki
    // jagah lagao"): the clip goes along, and the video planner decides with the edit types (pgvector).
    // Until Dec 2026 the clip was dropped and the photo became the first frame of an unrelated new clip
    const clipForPicture = recentVideo?.mimeType.startsWith('video/') && attached.length > 0 && (!newerPicture || namesClip) ? recentVideo : undefined;
    const newVideo = (gif: boolean): ImageRequest => ({
      kind: 'video',
      gif,
      attached,
      previous: fromPicture(REFERS_TO_PICTURE.test(text) && (gif || !clip)),
      context,
      ...((clip ?? clipForPicture) && !gif ? { previousVideo: clip ?? clipForPicture } : {}),
    });

    // The composer's "Create image" / "Create video" / "Create GIF" modes are explicit
    if (dto.mode === 'video' || dto.mode === 'gif') {
      return newVideo(dto.mode === 'gif');
    }
    if (dto.mode === 'image') return { kind: 'image', attached, previous: [], context };
    // "ppt with images bana do", "cover ki photo badlo" after a deck: the presentation's own photos
    if (wantsSlides(text, dto.messages?.slice(0, -1))) return null;
    // The answer to Leo's "image or video?": the scene asked for just before is made (the planners
    // read it in the chat)
    const asked = dto.messages?.at(-2);
    if (asked?.role === 'assistant' && askedMediaChoice(asked.content)) {
      const choice = mediaChoice(text);
      const scene = dto.messages?.at(-3)?.content?.trim().slice(0, 800);
      const chosen = `${context}\n(The latest message answers Leo's question "image or video?". Make what the user asked for just before: "${scene}")`;
      if (choice === 'image') return { kind: 'image', attached, previous: [], context: chosen };
      if (choice) return { ...newVideo(choice === 'gif'), context: chosen };
    }

    // What the word rules would say; the fallback when the intent model can't be asked
    const byRules = (): ImageRequest | null => {
      if (isVideoRequest(text)) return newVideo(wantsGif(text));
      // "shirt red kar do", "part 2" right after Leo's clip
      if (clip && previousVideoUse(text)) return newVideo(false);
      if (isImageRequest(text)) return { kind: 'image', attached, previous: [], context };
      if (attached.length && isImageEditRequest(text)) return { kind: 'image', attached, previous: [], context };
      if (!attached.length && pictures.length && isImageEditRequest(text)) return { kind: 'image', attached: [], previous: pictures, context };
      return null;
    };
    // "can u generate gif, yes or no" asks about Leo: answered in text, never left to a model's call
    if (asksYesOrNo(text)) return null;
    // "Don't create any image", "pehle discuss karte hain": never overruled by a model's guess
    if (refusesMedia(text)) return null;
    // Greetings ("hi", "hello", "kaise ho", etc.): fast-path out immediately, don't query intent model
    if (isGreeting(text.trim())) return null;
    // "mujhe ek php ka page bana ke do with modern design and layout": code, written in the reply.
    // The intent model once read "design and layout" as a picture (Dec 2026); a clip that is
    // named outright ("website ka promo video") still goes to the video rules / model below
    if (asksForCode(text) && !isVideoRequest(text) && !attached.length) return null;
    // Guests can't make pictures; the rules route them to the "log in" answer
    if (!user) return byRules();

    // Logged in: the message's meaning decides (a small model with the recent chat), not word lists,
    // whenever it could be about pictures, videos or GIFs or follows one of Leo's pictures
    const rules = byRules();
    // A scene with a length in seconds ("two friends arguing at a tea stall, 10 sec") is usually a
    // clip even without the word "video": the intent model decides (27 Nov 2026, it went to chat)
    const clipLength = guessVideoSeconds(text) !== undefined;
    // What the user told Leo before ("discuss image ideas before creating") steers the decision
    const memories = (loaded.memories ?? []).map((m) => m.content);
    if (!rules && !recent.length && !recentVideo && !mentionsPictures(text) && !mentionsVideo(text) && !clipLength) {
      // "create a man standing on truck roof": when the intent model reads a scene to show, Leo asks
      // whether it should be an image or a video (21 Dec 2026: the chat model said it couldn't draw it)
      if (attached.length || !makesSomething(text)) return null;
      const scene = await this.images.intent(text, intentContext, false, randomUUID(), false, memories);
      return scene === 'create' || scene === 'video' || scene === 'gif' ? 'ask' : null;
    }
    let intent = await this.images.intent(text, intentContext, pictures.length > 0 || attached.length > 0, randomUUID(), !!recentVideo, memories);
    if (intent === null) return rules;
    // Right after Leo's video, "Hindi audio chahiye" / "real drone shot hona chahiye" is a change to it
    if (intent === 'none' && recentVideo && !attached.length && asksVideoChange(text)) intent = recentVideo.mimeType === 'image/gif' ? 'gif' : 'video';
    // A still picture is never the answer to "… video banao" (unless a picture is named: "video thumbnail")
    if (intent === 'create' && isVideoRequest(text) && !STILL_PICTURE.test(text)) intent = wantsGif(text) ? 'gif' : 'video';
    // Right after Leo's video, a change ("zoom in-out daalo", "angles badlo") is a new video
    if (recentVideo && !attached.length && !STILL_PICTURE.test(text) && (intent === 'edit' || (intent === 'create' && mentionsVideo(text)))) {
      intent = recentVideo.mimeType === 'image/gif' ? 'gif' : 'video';
    }
    // A logo, text or print put into the clip, or a change to a clip named outright ("the video which
    // u have created usmein …"), is a change to that clip even when the intent model reads a picture
    if (clip && ((addsToClip && (intent === 'create' || intent === 'edit')) || (namesClip && intent === 'edit'))) intent = 'video';
    // A photo with "… updated video do" right after Leo's clip is about the clip, not a picture edit
    if (clipForPicture && intent === 'edit' && mentionsVideo(text) && !STILL_PICTURE.test(text)) intent = 'video';
    switch (intent) {
      case 'create':
        return { kind: 'image', attached, previous: [], context };
      case 'edit':
        return { kind: 'image', attached, previous: fromPicture(true), context };
      case 'video':
        return { kind: 'video', attached, previous: [], context, ...((clip ?? clipForPicture) ? { previousVideo: clip ?? clipForPicture } : {}) };
      case 'animate':
        return { kind: 'video', attached, previous: fromPicture(true), context, ...(clipForPicture ? { previousVideo: clipForPicture } : {}) };
      case 'gif':
        return { kind: 'video', gif: true, attached, previous: [], context };
      case 'animate_gif':
        return { kind: 'video', gif: true, attached, previous: fromPicture(true), context };
      default:
        return null;
    }
  }

  private async prepareVideo(
    dto: ChatRequestDto,
    user: AuthUser | undefined,
    clientIp: string | undefined,
    request: ImageRequest,
  ): Promise<PreparedVideo> {
    const requestId = randomUUID();
    const userTier = userTierOf(user);
    const quotaSubject: QuotaSubject = { tier: userTier, userId: user?.id, ip: clientIp, unlimited: isUnlimitedUser(user) };
    if (user && !this.videos.isConfigured()) throw new ServiceUnavailableException('Video creation is not available right now.');
    // The server is restarting (a deploy): a clip started now could be cut off
    if (this.shuttingDown) throw new ServiceUnavailableException('Leo is updating right now. Please try the video again in a minute.');
    // Taken from today's allowance now (atomically), so several sent at once can't all pass;
    // guests are asked to log in, as videos are saved to the account
    const mediaKey = await this.quota.reserveMedia(quotaSubject, 'video');
    try {
      if (!user) throw new ForbiddenException('Log in to create videos with Leo.');
      await this.quota.check(quotaSubject);
      return await this.prepareVideoTurn(dto, user, request, { requestId, userTier, quotaSubject, mediaKey });
    } catch (err) {
      await this.quota.releaseMedia(mediaKey).catch(() => undefined);
      throw err;
    }
  }

  private async prepareVideoTurn(
    dto: ChatRequestDto,
    user: AuthUser,
    request: ImageRequest,
    { requestId, userTier, quotaSubject, mediaKey }: { requestId: ReturnType<typeof randomUUID>; userTier: UserTier; quotaSubject: QuotaSubject; mediaKey: string },
  ): Promise<PreparedVideo> {
    const text = (dto.messages?.at(-1)?.content ?? dto.prompt ?? '').trim();
    // The first picture attached now (or the one Leo just made) becomes the first frame
    const files = request.attached.length ? await this.attachments.findOwned(user.id, request.attached) : new Map();
    const pictures = request.previous.length ? request.previous : [...files.values()];
    const [image] = pictures.length ? await this.attachments.imageDataUrls(pictures.slice(0, 1)) : [];
    const promptText = text || 'Bring the attached picture to life';
    // Not readable: a new clip of the same scene is made, as for a chat without one. With a picture it
    // only goes along when the picture may be a face to put into it (see clipForPicture)
    const previousVideo = request.previousVideo ? await this.attachments.previousVideo(request.previousVideo) : undefined;

    const prepared: PreparedVideo = {
      video: {
        userId: user.id,
        image,
        previousVideo,
        options: {
          aspectRatio: dto.videoOptions?.aspectRatio,
          audio: dto.videoOptions?.audio,
          style: dto.videoOptions?.style,
          camera: dto.videoOptions?.camera,
          ...(request.gif ? { gif: true } : {}),
        },
        context: withEarlierContext(request.context, undefined, request.memories),
      },
      track: { requestId, userId: user.id, conversationId: dto.conversationId, userTier },
      userText: promptText,
      replyId: randomUUID(),
      quotaSubject,
      mediaKey,
    };
    if (!dto.conversationId) {
      await this.quota.consume(quotaSubject);
      return prepared;
    }
    const saved = await this.saveUserTurn({
      dto,
      userId: user.id,
      conversationId: dto.conversationId,
      quotaSubject,
      content: text,
      attachmentIds: request.attached,
      promptText,
      requestId,
      modelId: 'video',
    });
    prepared.video.context = withEarlierContext(request.context, saved.summary, request.memories);
    prepared.conversationId = dto.conversationId;
    prepared.titlePromise = saved.titlePromise;
    return prepared;
  }

  private async prepareImage(
    dto: ChatRequestDto,
    user: AuthUser | undefined,
    clientIp: string | undefined,
    request: ImageRequest,
  ): Promise<PreparedImage> {
    const requestId = randomUUID();
    const userTier = userTierOf(user);
    const quotaSubject: QuotaSubject = { tier: userTier, userId: user?.id, ip: clientIp, unlimited: isUnlimitedUser(user) };
    if (user && !this.images.isConfigured()) throw new ServiceUnavailableException('Image creation is not available right now.');
    // Taken from today's allowance now (atomically), so several sent at once can't all pass;
    // guests are asked to log in, as pictures are saved to the account
    const mediaKey = await this.quota.reserveMedia(quotaSubject, 'image');
    try {
      if (!user) throw new ForbiddenException('Log in to create images with Leo.');
      await this.quota.check(quotaSubject);
      return await this.prepareImageTurn(dto, user, request, { requestId, userTier, quotaSubject, mediaKey });
    } catch (err) {
      await this.quota.releaseMedia(mediaKey).catch(() => undefined);
      throw err;
    }
  }

  private async prepareImageTurn(
    dto: ChatRequestDto,
    user: AuthUser,
    request: ImageRequest,
    { requestId, userTier, quotaSubject, mediaKey }: { requestId: ReturnType<typeof randomUUID>; userTier: UserTier; quotaSubject: QuotaSubject; mediaKey: string },
  ): Promise<PreparedImage> {
    const text = (dto.messages?.at(-1)?.content ?? dto.prompt ?? '').trim();
    const files = request.attached.length ? await this.attachments.findOwned(user.id, request.attached) : new Map();
    const toEdit = request.previous.length ? request.previous : [...files.values()];
    const references = toEdit.length ? await this.attachments.imageDataUrls(toEdit) : [];
    const promptText = text || 'Create an image from the attached picture';

    const prepared: PreparedImage = {
      image: {
        userId: user.id,
        references,
        options: dto.imageOptions,
        context: withEarlierContext(request.context, undefined, request.memories),
        subject: request.subject,
        leoPicture: isLeoPicture(user.id, toEdit),
      },
      track: { requestId, userId: user.id, conversationId: dto.conversationId, userTier },
      userText: promptText,
      replyId: randomUUID(),
      quotaSubject,
      mediaKey,
    };
    if (!dto.conversationId) {
      await this.quota.consume(quotaSubject);
      return prepared;
    }
    const saved = await this.saveUserTurn({
      dto,
      userId: user.id,
      conversationId: dto.conversationId,
      quotaSubject,
      content: text,
      attachmentIds: request.attached,
      promptText,
      requestId,
      modelId: 'image',
    });
    // Older parts of a long chat reach the planner through the chat's running summary
    prepared.image.context = withEarlierContext(request.context, saved.summary, request.memories);
    prepared.conversationId = dto.conversationId;
    prepared.titlePromise = saved.titlePromise;
    return prepared;
  }

  /**
   * Plans and creates the picture, saves it with Leo's reply, and streams progress: a
   * "generating_image" status first, then the picture, then a short line in the user's language.
   */
  async *streamImage(prepared: PreparedImage, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    // The picture was counted when the request came in: given back unless one is made
    const made = { kept: false };
    try {
      yield* this.makeImage(prepared, made, signal);
    } finally {
      if (!made.kept) await this.quota.releaseMedia(prepared.mediaKey).catch(() => undefined);
    }
  }

  private async *makeImage(prepared: PreparedImage, made: { kept: boolean }, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const { track } = prepared;
    const { userId, references } = prepared.image;
    const startedAt = Date.now();
    yield { type: 'status', status: 'generating_image' };

    const plan = await this.images.plan(
      prepared.userText,
      references.length,
      track.requestId,
      track.userTier,
      prepared.image.options,
      prepared.image.context,
      references,
      prepared.image.subject,
      prepared.image.leoPicture,
    );
    const toTry = this.images.modelsToTry(plan, track.userTier);
    const usage = {
      style: plan.style,
      method: plan.method,
      candidates: toTry.map((m) => m.id),
      estCostUsd: toTry[0]?.estCostUsd ?? 0,
      // The kind of picture that chose the model (admin request log)
      ...(plan.promptType ? { promptType: plan.promptType.name, promptTypeSimilarity: plan.promptType.similarity, promptTypeRouted: true } : {}),
    };
    const typeNote = plan.promptType ? `type #${plan.promptType.id} ${plan.promptType.name} (${plan.promptType.similarity.toFixed(2)}, score ${plan.promptType.score ?? '?'}); ` : '';
    // Stopped (the stop button, or a newer message in this chat): nothing is drawn, saved or shown,
    // and the picture is not counted against today's allowance (made.kept stays false)
    const stopped = (when: string, costUsd?: number) =>
      this.tracker.recordImage(track, { ...usage, reason: `stopped by the user ${when}`, costUsd, latencyMs: Date.now() - startedAt, status: 'aborted', errorKind: 'aborted', fallbackCount: 0 });
    if (signal?.aborted) {
      stopped('before drawing');
      return;
    }
    // Tell the user what is being made ("Creating a wide illustration…"), never which model
    if (!plan.blocked) yield { type: 'status', status: 'generating_image', label: imageProgressLabel(plan) };

    let reply = plan.reply;
    let created: PublicAttachment | undefined;
    let model: string | undefined;
    if (plan.blocked) {
      this.tracker.recordImage(track, { ...usage, reason: 'blocked by the planner', latencyMs: Date.now() - startedAt, status: 'rejected', errorKind: 'blocked', fallbackCount: 0 });
    } else {
      try {
        const first = await this.images.generate(plan, track.userTier, references, signal);
        // Checked against the request before it is shown; one corrected retry when it is wrong
        const checked = yield* this.checkImage(prepared, plan, first, signal);
        if (signal?.aborted) {
          stopped('while drawing', (checked.costUsd || first.costUsd) ?? undefined);
          return;
        }
        const image = checked.image;
        if (checked.note) reply = checked.note;
        created = await this.attachments.createGenerated(userId, image.data, image.mediaType, `leo-${plan.style}-${new Date().toISOString().slice(0, 10)}`, checked.prompt);
        model = image.model.id;
        made.kept = true;
        this.tracker.recordImage(track, {
          ...usage,
          finalModel: image.model.id,
          reason: `${typeNote}${plan.style} ${plan.aspectRatio} (${plan.method}): ${image.model.name}${image.resolution ? ` at ${image.resolution}` : ''}${image.failures?.length ? ` | failed first: ${image.failures.join('; ')}` : ''}${checked.summary ? ` | ${checked.summary}` : ''}`,
          costUsd: (checked.costUsd || image.costUsd) ?? undefined,
          latencyMs: Date.now() - startedAt,
          status: 'success',
          fallbackCount: image.fallbackCount,
        });
      } catch (err) {
        if (signal?.aborted) {
          stopped('while drawing');
          return;
        }
        const blocked = err instanceof ImageBlockedError;
        // The admin log keeps what the provider said ("Seedream blocked this request through content moderation")
        const reason = (blocked && err.detail) || (err as Error).message;
        this.tracker.recordImage(track, { ...usage, reason: reason.slice(0, 300), latencyMs: Date.now() - startedAt, status: blocked ? 'rejected' : 'failed', errorKind: blocked ? 'blocked' : 'image_failed', fallbackCount: 0 });
        if (!blocked) {
          // After a text answer: the answer stays, with a line that the picture failed
          if (prepared.afterAnswer !== undefined) {
            yield* this.addToAnswer(prepared, failedImageReply(prepared.userText));
            return;
          }
          if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, failedImageReply(prepared.userText)).catch(() => undefined);
          throw err;
        }
        // Explain why (usually a copyrighted character) and suggest an original one, in the user's language
        reply = blockedImageReply(prepared.userText);
      }
    }

    if (created) yield { type: 'images', images: [created] };
    // After a text answer: the picture joins that reply; its text only gets a line when something
    // is off (the check's note, a blocked picture), not "Here's your picture!"
    if (prepared.afterAnswer !== undefined) {
      if (created && prepared.conversationId) await this.attachments.linkToMessage(userId, [created.id], prepared.replyId).catch((e) => this.logger.warn(`Could not link the picture to the answer: ${e.message}`));
      if (reply !== plan.reply || !created) yield* this.addToAnswer(prepared, reply);
      return;
    }
    yield { type: 'chunk', content: reply };

    if (prepared.conversationId) {
      try {
        const message = await this.prisma.message.create({
          data: { id: prepared.replyId, conversationId: prepared.conversationId, role: 'assistant', content: reply, model },
        });
        if (created) await this.attachments.linkToMessage(userId, [created.id], message.id);
        // Like a text reply: a long chat's older messages are folded into its summary
        this.memory.refreshInBackground(prepared.conversationId);
      } catch (dbErr: any) {
        this.logger.warn(`Could not save the image reply: ${dbErr.message}`);
      }
    }
    const title = await prepared.titlePromise;
    if (title && !signal?.aborted) yield { type: 'title', title };
  }

  /**
   * The picture for a "correct this and give the image" request, drawn from the answer just given:
   * the answer goes to the planner and the picture check as Leo's latest reply, so the picture
   * shows that solution. It joins the same reply; today's image allowance is counted as usual.
   */
  private async *drawAfterAnswer(prepared: PreparedChat, answer: string, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const { request, userId } = prepared.thenImage!;
    const base = {
      track: { ...prepared.track, requestId: randomUUID() },
      userText: prepared.userText,
      conversationId: prepared.conversationId,
      replyId: prepared.replyId,
      quotaSubject: prepared.quotaSubject,
      afterAnswer: answer,
    };
    let mediaKey: string;
    try {
      if (!this.images.isConfigured()) throw new ServiceUnavailableException('Image creation is not available right now.');
      mediaKey = await this.quota.reserveMedia(prepared.quotaSubject, 'image');
    } catch (err) {
      // e.g. today's pictures are used up: the answer stands, with the reason
      yield* this.addToAnswer({ ...base, image: { userId, references: [] }, mediaKey: '' } as PreparedImage, (err as Error).message);
      return;
    }
    const files = request.attached.length ? await this.attachments.findOwned(userId, request.attached) : new Map<string, Attachment>();
    const toEdit = request.previous.length ? request.previous : [...files.values()].filter((f) => f.kind === 'image');
    const references = toEdit.length ? await this.attachments.imageDataUrls(toEdit as Attachment[]) : [];
    const context = `${request.context ? `${request.context}\n` : ''}User: ${prepared.userText.slice(0, 1000)}\nLeo: ${answer.replace(/\s+/g, ' ').slice(0, 4000)}`;
    yield* this.streamImage(
      {
        ...base,
        image: {
          userId,
          references,
          context: withEarlierContext(context, undefined, request.memories),
          subject: request.subject,
          leoPicture: isLeoPicture(userId, toEdit as { storagePath?: string | null }[]),
        },
        mediaKey,
      },
      signal,
    );
  }

  /** Adds a line under a text answer already shown and saved (a picture that is still wrong, failed or was blocked). */
  private async *addToAnswer(prepared: PreparedImage, line: string): AsyncGenerator<StreamEvent> {
    const text = `\n\n${line.trim()}`;
    yield { type: 'chunk', content: text };
    if (!prepared.conversationId) return;
    await this.prisma.message
      .update({ where: { id: prepared.replyId }, data: { content: `${prepared.afterAnswer ?? ''}${text}` } })
      .catch((e: Error) => this.logger.warn(`Could not add to the answer: ${e.message}`));
  }

  /**
   * Checks a finished picture against the request (ImageCheckService). On a critical problem it
   * makes the picture once more from the checker's corrected instruction and checks that too; the
   * better of the two is kept. When the kept picture is still wrong, `note` tells the user what is
   * off instead of a reply that claims it is done. Without the checker the picture is used as is.
   */
  private async *checkImage(
    prepared: PreparedImage,
    plan: ImagePlan,
    first: GeneratedImage,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent, { image: GeneratedImage; prompt: string; note?: string; costUsd?: number; summary?: string }> {
    const plain = { image: first, prompt: plan.prompt };
    if (!this.imageCheck || this.imageCheck.unavailable()) return plain;
    const input = {
      requestId: prepared.track.requestId,
      userText: prepared.userText,
      prompt: plan.prompt,
      context: prepared.image.context,
      originals: prepared.image.references,
    };
    yield { type: 'status', status: 'generating_image', label: 'Checking the picture…' };
    const report = await this.imageCheck.check(first, input);
    const spent = (...xs: (number | undefined)[]) => xs.reduce<number>((sum, x) => sum + (x ?? 0), 0);
    const problems = (r: ImageCheckReport) => r.problems.filter((p) => p.severity === 'critical').map((p) => p.issue).join('; ');
    if (!report.evaluated) return { ...plain, costUsd: first.costUsd, summary: `check skipped: ${report.skipped}` };
    if (report.passed) return { ...plain, costUsd: spent(first.costUsd, report.costUsd), summary: 'check passed' };
    let kept = { image: first, prompt: plan.prompt, report };
    let costUsd = spent(first.costUsd, report.costUsd);
    let summary = `check failed: ${problems(report)}`;
    if (report.fixPrompt && !signal?.aborted) {
      yield { type: 'status', status: 'generating_image', label: 'Fixing the picture…' };
      try {
        const second = await this.images.generate({ ...plan, prompt: report.fixPrompt }, prepared.track.userTier, prepared.image.references, signal);
        const recheck = await this.imageCheck.check(second, { ...input, prompt: report.fixPrompt });
        costUsd += spent(second.costUsd, recheck.costUsd);
        // The retry wins unless it is checked and has more critical problems than the first
        if (!recheck.evaluated || criticalCount(recheck) <= criticalCount(report)) kept = { image: second, prompt: report.fixPrompt, report: recheck };
        summary += ` | retried: ${recheck.evaluated ? (recheck.passed ? 'passed' : `still failing: ${problems(recheck)}`) : `unchecked (${recheck.skipped})`}${kept.image === second ? '' : ', kept the first'}`;
      } catch (err) {
        summary += ` | retry failed: ${(err as Error).message}`.slice(0, 200);
      }
    }
    const stillWrong = kept.report.evaluated && !kept.report.passed;
    return { image: kept.image, prompt: kept.prompt, costUsd, summary: summary.slice(0, 600), ...(stillWrong && kept.report.note ? { note: kept.report.note } : {}) };
  }

  /**
   * Plans the clip, then makes it in a job that does not depend on this request: a clip takes
   * 30 seconds to a few minutes, longer than some proxies keep a stream open, so if the user
   * leaves, the video is still finished and saved with Leo's reply (which meanwhile says it is
   * being made). While the user waits, a "generating_video" status is repeated every few seconds.
   */
  async *streamVideo(prepared: PreparedVideo, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    // The clip was counted when the request came in: given back unless it is started (the job
    // itself gives it back if the clip then fails)
    const started = { kept: false };
    try {
      yield* this.makeVideo(prepared, started, signal);
    } finally {
      if (!started.kept) await this.quota.releaseMedia(prepared.mediaKey).catch(() => undefined);
    }
  }

  private async *makeVideo(prepared: PreparedVideo, started: { kept: boolean }, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const { track, mediaKey } = prepared;
    const { userId } = prepared.video;
    const startedAt = Date.now();
    const picture = prepared.video.image;
    // Labelled from the start: without a label the page shows its default "Creating your video…",
    // which is wrong for a GIF
    const asGif = prepared.video.options?.gif ? ({ gif: true } as const) : {};
    yield { type: 'status', status: 'generating_video', label: videoStartLabel(!!picture, !!asGif.gif), ...asGif };
    const previous = prepared.video.previousVideo;
    const plan = await this.videos.plan(prepared.userText, !!picture, track.requestId, track.userTier, prepared.video.options, prepared.video.context, picture, previous);
    // "Part 2" starts from the last frame of the clip before. A storyboard / collage / floor plan is
    // read for its scenes, not used as the first frame
    // A face from the photo: replaced in the job by the clip's first frame with that face put in
    // "Wahi shot dobara" (redo): the new clip starts from the clip's first frame (its last one if
    // the first can't be read), so the people, clothes and place stay
    let image =
      plan.previous === 'continue'
        ? previous?.lastFrame
        : plan.previous === 'redo'
        ? (previous?.data && (await firstFrame(previous.data).catch(() => undefined))) || previous?.lastFrame
        : plan.usePicture === false
        ? undefined
        : picture;
    // What the clip shows, kept with it for the next follow-up: an edit's prompt is only the change
    const changed = plan.previous === 'edit' || !!plan.localEdit;
    const shows = changed && previous?.shows ? `${previous.shows.slice(0, 2300)} Changed afterwards: ${plan.prompt}` : plan.prompt;
    const toTry = this.videos.modelsToTry(plan, track.userTier, !!image);
    const usage = {
      style: `${plan.aspectRatio} ${plan.seconds}s`,
      method: plan.method,
      candidates: plan.localEdit ? [LOCAL_EDIT_MODEL_ID] : toTry.map((m) => m.id),
      // At the length the model will actually make, with or without sound
      estCostUsd: toTry[0] ? videoCostUsd(toTry[0], toTry[0].durations ? clipSeconds(toTry[0], plan, track.userTier) : plan.seconds, plan.audio) : 0,
    };

    if (plan.blocked || plan.ask) {
      if (plan.blocked) this.tracker.recordVideo(track, { ...usage, reason: 'blocked by the planner', latencyMs: Date.now() - startedAt, status: 'rejected', errorKind: 'blocked', fallbackCount: 0 });
      yield { type: 'chunk', content: plan.reply };
      if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, plan.reply);
      const title = await prepared.titlePromise;
      if (title && !signal?.aborted) yield { type: 'title', title };
      return;

    }

    const gif = !!prepared.video.options?.gif;
    let label = videoProgressLabel(plan, !!image, gif);
    yield { type: 'status', status: 'generating_video', label, ...asGif };
    // From here the job owns the counted clip: it gives it back if the clip fails
    started.kept = true;
    // Saved first, so a chat reopened before the clip is ready says it is being made
    const pending = prepared.conversationId
      ? await this.prisma.message
        .create({ data: { id: prepared.replyId, conversationId: prepared.conversationId, role: 'assistant', content: videoPendingReply(prepared.userText, gif), model: 'video' } })
        .catch((err: Error) => this.logger.warn(`Could not save the video placeholder: ${err.message}`))
      : undefined;
    // Remembered with the provider's job id, so a restart or crash resumes the clip instead of losing it
    const durable = pending
      ? await this.prisma.videoJob
        .create({
          data: {
            messageId: pending.id,
            userId,
            conversationId: prepared.conversationId!,
            gif,
            prompt: shows,
            reply: [plan.reply, plan.note ?? ''].filter(Boolean).join(' '),
          },
        })
        .then(() => true)
        .catch((err: Error) => {
          this.logger.warn(`Could not save the video job: ${err.message}`);
          return false;
        })
      : false;
    const touchJob = (data: Prisma.VideoJobUpdateInput) =>
      durable && pending
        ? void this.prisma.videoJob.updateMany({ where: { messageId: pending.id, status: 'running' }, data }).catch(() => undefined)
        : undefined;
    // "Still mine": another instance doesn't pick it up while this one is waiting for the clip
    const heartbeat = durable ? setInterval(() => touchJob({ heartbeatAt: new Date() }), VIDEO_JOB_HEARTBEAT_MS) : undefined;
    heartbeat?.unref();
    const onSubmitted = (submitted: SubmittedVideoJob) =>
      touchJob({ providerJobId: submitted.id, modelId: submitted.modelId, seconds: submitted.seconds, heartbeatAt: new Date() });

    const job = (async (): Promise<{ created?: PublicAttachment; reply: string }> => {
      try {
        // Words on the clip, no sound, shorter, another shape: made on the file itself, no model
        if (plan.localEdit && !previous?.data) throw new VideoFailedError('Could not change the video right now. Please try again.', 'the previous clip could not be read');
        // The face from the photo goes into the clip's first and last frames first (both at once);
        // the new clip starts from the first and ends on the last
        if (plan.faceSwap && previous?.data && image) {
          const frames = await this.faceFrames(prepared, plan, previous, image);
          image = frames.first;
          plan.faceSwap = { instruction: plan.faceSwap.instruction, ...(frames.last ? { lastFrame: frames.last } : {}) };
        }
        // Another camera angle: that first frame is redrawn from the angle first; the clip starts from it
        if (plan.angleFrame && image) image = await this.angleFrame(prepared, plan, image);
        const video: Partial<IntelligentVideo> & GeneratedVideo = plan.localEdit
          ? await this.videos.editLocally(plan, previous!.data!)
          : this.videoIntelligence
          ? await this.videoIntelligence.generate({
            plan,
            tier: track.userTier,
            image,
            userText: prepared.userText,
            requestId: track.requestId,
            userId,
            conversationId: prepared.conversationId,
            messageId: prepared.conversationId ? prepared.replyId : undefined,
            onRetry: () => (label = gif ? 'Improving your GIF (one more try)…' : 'Improving your video (one more try)…'),
            onSubmitted,
          })
          : await this.videos.generate(plan, track.userTier, image, undefined, onSubmitted);
        // The face from the photo put into Leo's clip: the clip keeps its own sound (the video model
        // makes new sound every time, so the background changed with each face, Dec 2026). Free, made
        // with ffmpeg; when it can't be done the new clip's own sound stays
        let keptSound = false;
        if (plan.faceSwap && plan.audio && previous?.data && previous.hasAudio) {
          try {
            video.data = await withSoundOf(video.data, previous.data);
            video.missingSound = undefined;
            keptSound = true;
          } catch (err) {
            this.logger.warn(`[${track.requestId}] Could not keep the clip's own sound after the face change (${(err as Error).message}); the new sound stays`);
          }
        }
        const quality = video.quality;
        const retryCount = video.retryCount ?? 0;
        // Billing rule: a clip counts against the daily limit when it delivers the request. When the
        // quality check (after any retry) still finds an important miss, the allowance is given back.
        const missed = !!quality?.evaluated && quality.retryable.length > 0;
        if (missed || video.missingSound) await this.quota.releaseMedia(mediaKey).catch(() => undefined);
        const day = new Date().toISOString().slice(0, 10);
        let created: PublicAttachment;
        let reply = [
          plan.reply,
          plan.askedSeconds && video.seconds < plan.askedSeconds ? lengthNote(prepared.userText, plan.askedSeconds, video.seconds, maxVideoSeconds(track.userTier), video.model.durations) : '',
          plan.note ?? '',
          video.missingSound ? missingSoundNote(prepared.userText) : missed ? notCountedNote(prepared.userText) : '',
        ]
          .filter(Boolean)
          .join(' ');
        if (gif) {
          try {
            created = await this.attachments.createGenerated(userId, await videoToGif(video.data), 'image/gif', `leo-gif-${day}`, shows);
          } catch (gifErr) {
            // The clip was made (and paid for): give it as a video rather than nothing
            this.logger.warn(`[${track.requestId}] GIF conversion failed (${(gifErr as Error).message}); sending the video`);
            created = await this.attachments.createGenerated(userId, video.data, video.mediaType, `leo-video-${day}`, shows);
            reply = gifFallbackReply(prepared.userText);
          }
        } else {
          created = await this.attachments.createGenerated(userId, video.data, video.mediaType, `leo-video-${day}`, shows);
        }
        this.tracker.recordVideo(track, {
          ...usage,
          style: `${plan.aspectRatio} ${video.seconds}s`,
          finalModel: video.model.id,
          reason:
            `${plan.aspectRatio} ${video.seconds}s${plan.localEdit ? ' changed with ffmpeg' : plan.faceSwap ? ` with the face from the photo in the ${plan.faceSwap.lastFrame ? 'first and last frames' : 'first frame only'}` : plan.previous === 'edit' ? ' edited clip' : plan.previous === 'continue' ? ' continued clip' : plan.previous === 'redo' ? (plan.angleFrame ? ' made again from another angle' : ' made again from the first frame') : image ? ' from a picture' : ''}${plan.audio ? (video.missingSound ? ' SOUND MISSING' : keptSound ? ' with the sound of the previous clip' : ' with sound') : ''} (${plan.method}${plan.routingMode ? `, ${plan.routingMode} routing` : ''}): ${video.model.name}` +
            `${plan.routeReason ? ` | ${plan.routeReason}` : ''}${video.failures?.length ? ` | failed first: ${video.failures.join('; ')}` : ''}${retryCount ? ' | retried once after the quality check' : ''}`,
          // Every clip paid for in this request (a retry included)
          costUsd: video.totalCostUsd ?? video.costUsd,
          latencyMs: video.latencyMs,
          status: 'success',
          fallbackCount: video.fallbackCount,
          retryCount,
          validation: quality?.evaluated ? `quality ${quality.passed ? 'pass' : 'fail'} ${quality.score}` : quality?.skipped ? `quality not checked: ${quality.skipped}`.slice(0, 120) : undefined,
        });
        if (pending) {
          await this.prisma.message.update({ where: { id: pending.id }, data: { content: reply, model: video.model.id } });
          await this.attachments.linkToMessage(userId, [created.id], pending.id);
        }
        touchJob({ status: 'done' });
        return { created, reply };
      } catch (err) {
        const blocked = err instanceof VideoBlockedError;
        // The provider's own reason when there is one (e.g. "Key limit exceeded"), not the user message
        const reason = (err as { detail?: string }).detail || (err as Error).message;
        this.tracker.recordVideo(track, { ...usage, reason: reason.slice(0, 300), latencyMs: Date.now() - startedAt, status: blocked ? 'rejected' : 'failed', errorKind: blocked ? 'blocked' : 'video_failed', fallbackCount: 0 });
        await this.quota.releaseMedia(mediaKey).catch(() => undefined);
        const reply = blocked ? blockedVideoReply(prepared.userText) : failedVideoReply(prepared.userText);
        // 'video-failed': no longer shown as "being made" when the chat is reopened
        if (pending) await this.prisma.message.update({ where: { id: pending.id }, data: { content: reply, model: 'video-failed' } }).catch(() => undefined);
        touchJob({ status: 'failed' });
        return { reply };
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }
    })();
    // A restart waits for this clip (see beforeApplicationShutdown) instead of losing it
    this.videoJobs.add(job);
    void job.finally(() => this.videoJobs.delete(job));

    // Keep the stream alive (and the user informed) until the clip is ready or the user leaves
    let result: { created?: PublicAttachment; reply: string } | undefined;
    while (!result) {
      result = await Promise.race([job, new Promise<undefined>((r) => setTimeout(r, VIDEO_HEARTBEAT_MS))]);
      if (signal?.aborted) return;
      if (!result) yield { type: 'status', status: 'generating_video', label, ...asGif };
    }

    // A GIF is shown like a picture; a clip in the video player
    if (result.created) yield result.created.kind === 'image' ? { type: 'images', images: [result.created] } : { type: 'videos', videos: [result.created] };
    yield { type: 'chunk', content: result.reply };
    const title = await prepared.titlePromise;
    if (title && !signal?.aborted) yield { type: 'title', title };
  }

  /**
   * The first and last frames of Leo's clip with the face (or person) from the user's photo put in,
   * made at the same time: the clip that follows starts from the first and ends on the last, so it
   * opens on the scene with the new face (not on the photo), keeps that face and still moves as the
   * clip did. The same frame at both ends kept the loco pilot on the step for all 4 seconds (Dec
   * 2026). No clip without the first; without the last (none, or the editor failed) only the first
   * frame is sent.
   */
  private async faceFrames(prepared: PreparedVideo, plan: VideoPlan, clip: PreviousVideo, face: string): Promise<{ first: string; last?: string }> {
    const [first, last] = await Promise.allSettled([
      this.faceFrame(prepared, plan, () => firstFrame(clip.data!), face, 'first'),
      clip.lastFrame ? this.faceFrame(prepared, plan, async () => clip.lastFrame!, face, 'last') : Promise.reject(new Error('the clip has no last frame')),
    ]);
    if (first.status === 'rejected') throw first.reason;
    if (last.status === 'rejected') {
      const why = ((last.reason as { detail?: string }).detail || (last.reason as Error).message).slice(0, 200);
      this.logger.warn(`[${prepared.track.requestId}] No face in the clip's last frame (${why}); the new clip starts from the first frame only`);
    }
    return { first: first.value, ...(last.status === 'fulfilled' ? { last: last.value } : {}) };
  }

  /**
   * One frame of Leo's clip (`which`) with the face (or person) from the user's photo put in, by the
   * best picture editor (Nano Banana; its backup when it fails). Logged as a picture of its own.
   */
  private async faceFrame(prepared: PreparedVideo, plan: VideoPlan, frame: () => Promise<string>, face: string, which: 'first' | 'last'): Promise<string> {
    const { track } = prepared;
    const startedAt = Date.now();
    const editor = IMAGE_MODELS_BY_STYLE.edit[0];
    const imagePlan: ImagePlan = { style: 'edit', aspectRatio: plan.aspectRatio, prompt: plan.faceSwap!.instruction, reply: '', blocked: false, method: 'llm', modelId: editor?.id };
    // Its own row in the usage log, next to the clip's
    const frameTrack: TrackContext = { ...track, requestId: `${track.requestId}:face-frame${which === 'last' ? '-last' : ''}` };
    const usage = { style: `edit: face into the ${which} frame of a video`, method: 'llm' as const, candidates: editor ? [editor.id] : [], estCostUsd: editor?.estCostUsd ?? 0 };
    try {
      const made = await this.images.generate(imagePlan, track.userTier, [await frame(), face]);
      this.tracker.recordImage(frameTrack, {
        ...usage,
        finalModel: made.model.id,
        reason: `face from the user's photo put into the ${which} frame of the previous clip: ${made.model.name}`,
        costUsd: made.costUsd,
        latencyMs: Date.now() - startedAt,
        status: 'success',
        fallbackCount: made.fallbackCount,
      });
      return `data:${made.mediaType};base64,${made.data.toString('base64')}`;
    } catch (err) {
      const blocked = err instanceof ImageBlockedError;
      const detail = ((err as { detail?: string }).detail || (err as Error).message).slice(0, 300);
      this.tracker.recordImage(frameTrack, { ...usage, reason: detail, latencyMs: Date.now() - startedAt, status: blocked ? 'rejected' : 'failed', errorKind: blocked ? 'blocked' : 'image_failed', fallbackCount: 0 });
      // The clip's own error path then answers the user (blocked: "can't create that"; else try again)
      const where = which === 'last' ? 'face frame (last)' : 'face frame';
      if (blocked) throw new VideoBlockedError(undefined, `${where}: ${detail}`);
      throw new VideoFailedError('Could not put the face into the video right now. Please try again.', `${where}: ${detail}`);
    }
  }

  /**
   * "Redo" from another camera angle (front, side, above…): the first frame of Leo's clip redrawn
   * from that angle by the best picture editor, so the new clip starts from it. When the editor
   * fails, the clip still starts from the first frame as it is. Logged as a picture of its own.
   */
  private async angleFrame(prepared: PreparedVideo, plan: VideoPlan, frame: string): Promise<string> {
    const { track } = prepared;
    const startedAt = Date.now();
    const editor = IMAGE_MODELS_BY_STYLE.edit[0];
    const imagePlan: ImagePlan = { style: 'edit', aspectRatio: plan.aspectRatio, prompt: plan.angleFrame!.instruction, reply: '', blocked: false, method: 'llm', modelId: editor?.id };
    const frameTrack: TrackContext = { ...track, requestId: `${track.requestId}:angle-frame` };
    const usage = { style: 'edit: first frame of a video from another angle', method: 'llm' as const, candidates: editor ? [editor.id] : [], estCostUsd: editor?.estCostUsd ?? 0 };
    try {
      const made = await this.images.generate(imagePlan, track.userTier, [frame]);
      this.tracker.recordImage(frameTrack, {
        ...usage,
        finalModel: made.model.id,
        reason: `first frame of the previous clip redrawn from another angle: ${made.model.name}`,
        costUsd: made.costUsd,
        latencyMs: Date.now() - startedAt,
        status: 'success',
        fallbackCount: made.fallbackCount,
      });
      return `data:${made.mediaType};base64,${made.data.toString('base64')}`;
    } catch (err) {
      const blocked = err instanceof ImageBlockedError;
      const detail = ((err as { detail?: string }).detail || (err as Error).message).slice(0, 300);
      this.tracker.recordImage(frameTrack, { ...usage, reason: detail, latencyMs: Date.now() - startedAt, status: blocked ? 'rejected' : 'failed', errorKind: blocked ? 'blocked' : 'image_failed', fallbackCount: 0 });
      if (blocked) throw new VideoBlockedError(undefined, `angle frame: ${detail}`);
      this.logger.warn(`[${track.requestId}] Could not redraw the first frame from another angle (${detail}); the clip starts from the first frame as it is`);
      return frame;
    }
  }

  /**
   * Regenerate = answer the same last question again. The previous answer is replaced, and the
   * user's message is not stored a second time. Returns the id of a newly stored user message.
   */
  private async prepareRegeneration(conversationId: string, prompt: string): Promise<string | undefined> {
    const recent = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 2,
    });
    const [last, beforeLast] = recent;
    if (last?.role === 'assistant' && beforeLast?.role === 'user' && beforeLast.content === prompt) {
      await this.prisma.message.delete({ where: { id: last.id } });
      return;
    }
    if (last?.role === 'user' && last.content === prompt) return; // previous attempt never got an answer
    // History doesn't match (e.g. edited client-side): store the prompt like a normal message
    return (await this.prisma.message.create({ data: { conversationId, role: 'user', content: prompt } })).id;
  }

  async usage(user?: AuthUser, clientIp?: string) {
    return await this.quota.usage({ tier: userTierOf(user), userId: user?.id, ip: clientIp, unlimited: isUnlimitedUser(user) });
  }

  /** Counts one voice clip or prompt rewrite against today's allowance (throws 429 when used up). */
  async useHelper(kind: 'voice' | 'enhance', user?: AuthUser, clientIp?: string) {
    await this.quota.useHelper({ tier: userTierOf(user), userId: user?.id, ip: clientIp, unlimited: isUnlimitedUser(user) }, kind);
  }

  /** Saves what the user was shown (after the identity guard); `result` is absent for the fixed reply. */
  private async saveAssistantMessage(
    conversationId: string,
    id: string,
    content: string,
    result?: GenerationResult,
    sources: WebSource[] = [],
  ) {
    const model = result ? answeredBy(result) : undefined;
    const tokens =
      result?.usage.inputTokens !== undefined && result.usage.outputTokens !== undefined
        ? result.usage.inputTokens + result.usage.outputTokens
        : undefined;
    try {
      await this.prisma.message.create({
        data: {
          id,
          conversationId,
          role: 'assistant',
          content,
          tokens,
          model,
          ...(sources.length ? { sources: sources as unknown as Prisma.InputJsonValue } : {}),
        },
      });
      if (model) await this.prisma.conversation.update({ where: { id: conversationId }, data: { model } });
      this.memory.refreshInBackground(conversationId);
    } catch (dbErr: any) {
      this.logger.warn(`Could not save assistant message: ${dbErr.message}`);
    }
  }

  async generateChat(dto: ChatRequestDto, user?: AuthUser, clientIp?: string) {
    const ready = await this.prepare(dto, user, clientIp);
    if ('image' in ready) {
      let reply = '';
      let images: PublicAttachment[] = [];
      let title: string | undefined;
      for await (const ev of this.streamImage(ready)) {
        if (ev.type === 'chunk') reply += ev.content;
        else if (ev.type === 'images') images = ev.images;
        else if (ev.type === 'title') title = ev.title;
      }
      return { reply, images, conversationId: ready.conversationId, title, requestId: ready.track.requestId };
    }
    if ('video' in ready) {
      let reply = '';
      let videos: PublicAttachment[] = [];
      // A GIF comes as a picture
      let images: PublicAttachment[] = [];
      let title: string | undefined;
      for await (const ev of this.streamVideo(ready)) {
        if (ev.type === 'chunk') reply += ev.content;
        else if (ev.type === 'videos') videos = ev.videos;
        else if (ev.type === 'images') images = ev.images;
        else if (ev.type === 'title') title = ev.title;
      }
      return { reply, videos, ...(images.length ? { images } : {}), conversationId: ready.conversationId, title, requestId: ready.track.requestId };
    }
    const prepared = ready;
    const { decision } = prepared;

    if (prepared.fixedReply) {
      if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, prepared.fixedReply);
      return {
        reply: prepared.fixedReply,
        conversationId: prepared.conversationId,
        title: await prepared.titlePromise,
        requestId: decision.requestId,
      };
    }

    let result: GenerationResult;
    try {
      result = await this.gateway.complete(decision, prepared.messages, { temperature: prepared.temperature });
    } catch (err) {
      this.trackFailure(prepared, err);
      throw this.toHttpError(err);
    }
    this.tracker.record(prepared.track, decision, { status: 'success', result });
    this.countSearchIfUsed(prepared, result);
    const answer = sanitizeAnswer(stripPreamble(result.content), prepared.userText).content;
    const reply = result.finishReason === REPETITION ? `${answer}\n\n${repetitionNote(prepared.userText)}` : answer;

    if (prepared.conversationId) {
      await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, reply, result);
    }

    // The model and routing details stay server-side (llm_request_logs)
    return {
      reply,
      latencyMs: result.latencyMs,
      finishReason: result.finishReason,
      conversationId: prepared.conversationId,
      title: await prepared.titlePromise,
      notice: decision.notice,
      requestId: decision.requestId,
    };
  }

  /** A search the model chose to run counts against the daily allowance (forced ones were counted up front). */
  private countSearchIfUsed(prepared: PreparedChat, result: GenerationResult, gotSources = false) {
    if (!prepared.decision.webSearchOnDemand || !(result.usage.webSearches || gotSources)) return;
    void this.quota.consumeSearch(prepared.quotaSubject).catch((err: Error) => this.logger.warn(`Could not count web search: ${err.message}`));
  }

  private trackFailure(prepared: PreparedChat, err: unknown, startedAt = Date.now()) {
    const g = err instanceof GenerationError ? err : undefined;
    this.tracker.record(prepared.track, prepared.decision, {
      status: 'failed',
      errorKind: g?.cause.kind ?? 'unknown',
      errorMessage: (g?.cause.message ?? (err as Error | undefined)?.message)?.slice(0, 300),
      retryCount: g?.retryCount ?? 0,
      fallbackCount: g?.fallbackCount ?? 0,
      finalModel: g?.lastModel,
      latencyMs: Date.now() - startedAt,
    });
  }

  async *streamChat(prepared: PreparedChat, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const { decision } = prepared;
    const startedAt = Date.now();
    let titleSent = false;
    let attempt = 0;
    let resolvedTitle: string | undefined;
    // titlePromise never rejects (errors are caught where it is created)
    void prepared.titlePromise?.then((t) => (resolvedTitle = t));

    // Questions about the assistant itself get the fixed reply; no model is called
    if (prepared.fixedReply) {
      yield { type: 'meta', attempt: 1, notice: decision.notice };
      yield { type: 'chunk', content: prepared.fixedReply };
      if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, prepared.fixedReply);
      const title = await prepared.titlePromise;
      if (title && !signal?.aborted) yield { type: 'title', title };
      return;
    }

    // Every answer passes through the guard; if the model starts naming what it is, stop it there
    const answerGuard = new LeakGuard();
    const thinkingGuard = new LeakGuard();
    const stopModel = new AbortController();
    const streamSignal = signal ? AbortSignal.any([signal, stopModel.signal]) : stopModel.signal;

    // A note the model sometimes writes to itself before the answer is dropped
    const preamble = new PreambleFilter();
    // The slides' photos are made while the rest of the deck is still being written
    const slides = prepared.slides;
    const photos = slides
      ? new DeckPhotos(slides.photos, slides.userId && this.images.isConfigured() ? Number(process.env.SLIDES_MAX_PHOTOS || SLIDES_MAX_PHOTOS) : 0, (id, description) =>
          this.makeSlidePhoto(prepared, slides.userId!, id, description, streamSignal),
        )
      : undefined;

    const sources: WebSource[] = [];
    if (decision.webSearch) yield { type: 'status', status: 'searching' };
    // Harder questions show "Thinking" (with a timer) even when the model shares no thinking text,
    // like ChatGPT; every answer says what Leo is doing ("Solving your Sudoku", "Writing the code")
    // instead of bare dots, which looked stuck while a slow model started (Dec 2026)
    else yield { type: 'status', status: decision.showThinking ? 'thinking' : 'working', label: prepared.progressLabel };

    let result: GenerationResult | undefined;
    try {
      for await (const ev of this.gateway.stream(decision, prepared.messages, { temperature: prepared.temperature, signal: streamSignal })) {
        if (!titleSent && resolvedTitle) {
          titleSent = true;
          yield { type: 'title', title: resolvedTitle };
        }
        if (ev.type === 'sources') {
          const fresh = ev.sources.filter((s) => !sources.some((x) => x.url === s.url));
          if (fresh.length && sources.length < MAX_SOURCES) {
            sources.push(...fresh.slice(0, MAX_SOURCES - sources.length));
            yield { type: 'sources', sources: [...sources] };
          }
        } else if (ev.type === 'model') {
          // A new attempt (after a fallback) tells the UI to drop the failed attempt's thinking
          yield { type: 'meta', attempt: ++attempt, notice: decision.notice };
          // ...and that the answer is still coming (the first model was slow or failed)
          if (attempt > 1) yield { type: 'status', status: 'working', label: 'Still working on it' };
        } else if (ev.type === 'delta') {
          const text = preamble.push(ev.content);
          const guarded = text ? answerGuard.push(text) : '';
          const safe = photos ? photos.push(guarded) : guarded;
          if (safe) yield { type: 'chunk', content: safe };
          if (answerGuard.tripped && !stopModel.signal.aborted) stopModel.abort();
        } else if (ev.type === 'reasoning') {
          const safe = thinkingGuard.push(ev.content);
          if (safe) yield { type: 'reasoning', content: safe };
        } else {
          result = ev.result;
        }
      }
    } catch (err) {
      // Photos already started for slides that never came
      stopModel.abort();
      this.trackFailure(prepared, err, startedAt);
      // Saved, so a reopened chat shows the question was not answered (instead of a reply that
      // looks deleted); not when the user stopped it or part of an answer was already shown
      if (prepared.conversationId && !signal?.aborted && !answerGuard.text.trim()) {
        await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, failedChatReply(prepared.userText)).catch(() => undefined);
      }
      throw this.toHttpError(err);
    }

    const held = preamble.flush();
    const tail = (held ? answerGuard.push(held) : '') + answerGuard.flush();
    const rest = photos ? photos.push(tail) + photos.flush() : tail;
    if (rest) yield { type: 'chunk', content: rest };
    let shown = photos ? photos.text : answerGuard.text;
    if (answerGuard.tripped) {
      this.logger.warn(`[${decision.requestId}] Answer started describing the model; replaced with the fixed reply`);
      const reply = (shown.trim() ? '\n\n' : '') + identityReply(prepared.userText);
      yield { type: 'chunk', content: reply };
      shown += reply;
    } else if (result?.finishReason === REPETITION) {
      // The model was looping and was stopped: say so instead of ending mid-loop
      const note = `\n\n${repetitionNote(prepared.userText)}`;
      yield { type: 'chunk', content: note };
      shown += note;
    }

    if (result) {
      const leaked = answerGuard.tripped;
      this.tracker.record(prepared.track, decision, { status: result.aborted && !leaked ? 'aborted' : 'success', result });
      this.countSearchIfUsed(prepared, result, sources.length > 0);
      if (prepared.conversationId && shown) {
        // Search answers may carry 【source】 markers; the sources are stored separately
        await this.saveAssistantMessage(prepared.conversationId, prepared.replyId, shown.replace(/【[^】]*】/g, ''), result, sources);
      }
      if (result.finishReason === 'length' && !result.aborted && !leaked) yield { type: 'truncated' };
      if (photos?.making) {
        // The text is saved above; the photos join it (or their marks come off it) when they are done
        if (!signal?.aborted) yield { type: 'status', status: 'generating_image', label: 'Adding photos to your slides…' };
        const { made, failed } = await photos.settle();
        await this.attachments.linkToMessage(slides!.userId!, made, prepared.replyId).catch((e) => this.logger.warn(`Could not link the slide photos: ${e.message}`));
        if (failed.length && prepared.conversationId) {
          await this.prisma.message
            .update({ where: { id: prepared.replyId }, data: { content: withoutPhotos(shown.replace(/【[^】]*】/g, ''), failed) } })
            .catch((e: Error) => this.logger.warn(`Could not update the slides: ${e.message}`));
        }
      }
      // "Correct this and give the image": now the picture, drawn from the answer just given
      if (prepared.thenImage && !result.aborted && !leaked && shown.trim() && !signal?.aborted) {
        yield* this.drawAfterAnswer(prepared, shown.replace(/【[^】]*】/g, ''), signal);
      }
    }

    if (!titleSent && !signal?.aborted) {
      const title = await prepared.titlePromise;
      if (title) yield { type: 'title', title };
    }
  }
}
