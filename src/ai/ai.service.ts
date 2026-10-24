import {
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ChatRequestDto, ChatMessage } from './dto/chat.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AUTO_MODEL, SYSTEM_PROMPT } from './models.js';
import type { AuthUser } from '../auth/authenticated-request.js';
import { LlmRouterService } from '../llm/llm-router.service.js';
import { GenerationError, LlmGatewayService, type GenerationResult } from '../llm/llm-gateway.service.js';
import { answeredBy, UsageTrackerService, type TrackContext } from '../llm/usage-tracker.service.js';
import { ModelRegistryService } from '../llm/model-registry.service.js';
import { RoutingError } from '../llm/layers/cost-optimizer.service.js';
import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import { OpenRouterClient, type ChatMessageParam } from '../llm/openrouter.client.js';
import { AttachmentsService, type ModelInput, type TurnWithFiles } from '../uploads/attachments.service.js';
import { isFreeModel, ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import type { RoutingDecision, UserTier, WebSource } from '../llm/llm.types.js';
import type { Prisma } from '@prisma/client';
import { QuotaService, type QuotaSubject } from '../quota/quota.service.js';
import { ConversationMemoryService } from './conversation-memory.service.js';
import { UserMemoryService } from './user-memory.service.js';
import { findLeak, identityReply, isIdentityQuestion, LeakGuard, sanitizeAnswer } from './identity-guard.js';
import {
  currentDateLine,
  isMultiPart,
  needsWebSearch,
  WEB_ANSWER_GUIDE,
  WEB_ON_DEMAND_GUIDE,
  WEB_UNAVAILABLE_GUIDE,
} from './web-search.js';
import { toProviderMessages } from './message-format.js';

const DEFAULT_TITLE = 'New Chat';
// Title for chats that start with a greeting; replaced once the user asks something real
const GREETING_TITLE = 'General Discussion';
const ABOUT_TITLE = 'About Leo';

// "Enhance prompt": turns a rough draft into a clear, complete request, the way a prompt expert would
const ENHANCE_GUIDE = `You turn a user's rough message into a clear, well-structured prompt for an AI assistant, so it produces exactly what the user wants on the first try. Write it as the user ("I", "me", "my").

Facts stay exactly as given:
- Keep every fact the user gave (names, dates, times, company, reasons, numbers) and their goal. Never invent new facts or details.
- Use the recent conversation only to make references like "this", "iska", "ye wala" explicit.

Make it a strong prompt:
- State the task clearly at the start (e.g. "Write a formal half-day leave application to my manager").
- List the user's details neatly so none get missed (for example "Details: Name: ..., Company: ..., Time: ...").
- Add what a great result for this kind of task needs, as instructions rather than facts: the right format and parts (an application or email gets a subject line, greeting, short body and sign-off; code gets an explanation and an example; a comparison gets a table), the tone (formal, friendly, simple) and a sensible length.
- Fix spelling and grammar. Remove repetition and filler from voice typing.
- If the draft is unclear, repeated or garbled (often from voice typing), work out the most likely intent and write a clear request for it. Never return the draft unchanged.
- Keep the user's language and script: Hinglish stays Hinglish in English letters, English stays English.
- 2 to 6 short sentences or a short structured block. No answer to the prompt itself.

Examples
Draft: Mujhe ek application likh kar do jo ki mujhe likhni hai, kyunki main aaj office se half day le raha hoon. Half day lene ka reason hai ki mere ko kahin jaana hai. 3:00 baje ke aaspass mujhe jaana hai. Mera naam Vizit hai. Company name hai TSK India Technology.
Improved: Mere manager ke liye ek formal half-day leave application likh do. Details: Naam: Vizit, Company: TSK India Technology, Leave: aaj half day, 3:00 baje ke aaspaas nikalna hai, Reason: ek zaroori kaam se kahin jaana hai. Application mein subject line, polite greeting, chhota sa body aur sign-off ho, aur tone professional ho.

Draft: react me useeffect kya hota h
Improved: React mein useEffect hook kya hota hai aur kab use karte hain? Simple shabdon mein samjhao, ek chhota code example do, aur common galtiyan bhi batao.

Draft: Yeh current affairs pe aaj ki date to current affairs pe.
Improved: Aaj ki date ke important current affairs batao: India aur duniya ki top khabrein, har ek 1-2 line mein, short points mein.

Draft: compare iphone 16 and pixel 9
Improved: Compare the iPhone 16 and Pixel 9 across camera, battery, performance, software updates and price, in a table, then tell me which is better for which kind of user.

Output only the improved prompt. No preface, labels or quotes.`;
const GREETING = /^(hi+|hello+|hey+|hola|namaste|good\s+(morning|afternoon|evening)|wassup|yo|kaise\s+ho)[\s!.?]*$/i;
const SYSTEM_PROMPT_TOKENS = estimateTokens(SYSTEM_PROMPT);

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
  titlePromise?: Promise<string | undefined>;
  // Whose daily web-search allowance a search the model chooses to run counts against
  quotaSubject: QuotaSubject;
}

export type StreamEvent =
  // Sent to the browser as-is, so it never names the model or routing (that stays server-side)
  | { type: 'meta'; attempt: number; notice?: string }
  | { type: 'chunk'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'title'; title: string }
  // Live web search: shown while results are fetched, then the pages the answer used
  | { type: 'status'; status: 'searching' }
  | { type: 'sources'; sources: WebSource[] }
  // The answer was still cut off at the length limit after the follow-up calls
  | { type: 'truncated' };

const MAX_SOURCES = 6;

/** Plan of the request: Pro only while the paid plan has not lapsed. */
export function userTierOf(user?: Pick<AuthUser, 'plan'> & { planExpiresAt?: Date | null }, now = new Date()): UserTier {
  if (!user) return 'guest';
  const proActive = user.plan === 'pro' && (!user.planExpiresAt || new Date(user.planExpiresAt) > now);
  return proActive ? 'pro' : 'free';
}

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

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
  ) {}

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
      .trim();
    const firstWords = stripped.split(/\s+/).slice(0, 4).join(' ');
    const fallback = firstWords.charAt(0).toUpperCase() + firstWords.slice(1);
    return fallback.length > 30 ? fallback.slice(0, 30) + '...' : fallback || DEFAULT_TITLE;
  }

  /** Conversation title. Uses one tiny call to the cheapest model unless TITLE_STRATEGY=heuristic. */
  /**
   * "Enhance prompt": rewrites what the user typed into a clearer, more specific request, in the
   * same language. One small call to a strong, cheap model; nothing is stored.
   */
  async enhancePrompt(text: string, history: { role: string; content: string }[] = []): Promise<{ prompt: string }> {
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
          { role: 'system', content: ENHANCE_GUIDE },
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

  async generateSmartTitle(promptText: string, requestId = randomUUID()): Promise<string> {
    const clean = promptText.trim();
    if (!clean) return DEFAULT_TITLE;

    if (GREETING.test(clean)) return GREETING_TITLE;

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
  async prepareChat(dto: ChatRequestDto, user?: AuthUser, clientIp?: string): Promise<PreparedChat> {
    if (!this.gateway.isConfigured()) {
      throw new ServiceUnavailableException('AI service is not configured');
    }

    const turns: TurnWithFiles[] =
      dto.messages && dto.messages.length > 0
        ? dto.messages.map((m) => ({
            role: m.role,
            content: m.content ?? '',
            attachmentIds: m.role === 'user' && m.attachmentIds?.length ? m.attachmentIds : undefined,
          }))
        : dto.prompt?.trim()
          ? [{ role: 'user', content: dto.prompt }]
          : [];
    const history: ChatMessage[] = turns.map(({ role, content }) => ({ role, content }));

    const lastMessage = history[history.length - 1];
    const lastAttachmentIds = turns[turns.length - 1]?.attachmentIds ?? [];
    if (!lastMessage || lastMessage.role !== 'user' || (!lastMessage.content.trim() && !lastAttachmentIds.length)) {
      throw new BadRequestException('A user message is required');
    }

    // Uploaded files are for logged-in users; their own files only
    const allAttachmentIds = turns.flatMap((t) => t.attachmentIds ?? []);
    if (allAttachmentIds.length && !user) throw new ForbiddenException('Please log in to attach files.');
    const files = user && allAttachmentIds.length ? await this.attachments.findOwned(user.id, allAttachmentIds) : undefined;
    // A message that is only a file still needs words for the title, memory and search rules
    const promptText =
      lastMessage.content.trim() || `About the attached file: ${lastAttachmentIds.map((id) => files?.get(id)?.name).join(', ')}`;

    const requestId = randomUUID();
    const userTier = userTierOf(user);
    const track: TrackContext = { requestId, userId: user?.id, conversationId: dto.conversationId, userTier };

    // Daily message limit (guests by IP, users by account) and Pro's monthly budget
    const quotaSubject: QuotaSubject = { tier: userTier, userId: user?.id, ip: clientIp };
    const quota = await this.quota.check(quotaSubject);

    // Documents become text; images and PDFs become content parts (vision / file parser)
    const modelInput: ModelInput | undefined = files ? await this.attachments.buildModelInput(turns, files) : undefined;

    // Layers 1-4: decide which model answers BEFORE generating anything
    let decision: RoutingDecision;
    try {
      decision = await this.router.route({
        requestId,
        messages: modelInput?.routerMessages ?? history.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        systemPromptTokens: SYSTEM_PROMPT_TOKENS,
        userTier: quota.routingTier,
        pinnedModelId: dto.model && dto.model !== AUTO_MODEL ? dto.model : undefined,
        requiresVision: modelInput?.requiresVision,
        extraInputTokens: modelInput?.extraInputTokens,
        sessionId: dto.conversationId ?? requestId,
      });
    } catch (err) {
      if (err instanceof RoutingError) this.tracker.record(track, null, { status: 'rejected', errorKind: err.kind });
      throw this.toHttpError(err);
    }
    if (quota.notice && !decision.notice) decision.notice = quota.notice;

    const prepared: PreparedChat = {
      temperature: dto.temperature,
      // Today's date and time, so "what's the time / date / day" never needs a guess
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'system', content: currentDateLine(dto.timeZone) },
        ...(modelInput?.messages ?? history),
      ],
      decision,
      track,
      userText: promptText,
      fixedReply: isIdentityQuestion(lastMessage.content) ? identityReply(lastMessage.content) : undefined,
      quotaSubject,
    };

    // Long-term memory (all chats): what Leo knows about this user, e.g. the name they want to be called
    if (user) {
      const remembered = this.userMemory.contextMessage(await this.userMemory.list(user.id));
      if (remembered) prepared.messages.splice(2, 0, remembered);
      // "Call me buddy", "I'm a teacher", "forget that": update the memory in the background
      if (lastMessage.content.trim()) this.userMemory.learnInBackground(user.id, lastMessage.content);
    }

    // News, prices, scores, weather, "latest ...": answer from a live web search (daily allowance)
    // Decided by the keyword rules or by the decider model that read the prompt
    const wantsSearch =
      needsWebSearch(promptText, decision.classification.taskType) || !!decision.classification.needsWebSearch;
    if (!prepared.fixedReply && wantsSearch) {
      if (await this.quota.canSearch(quotaSubject)) {
        decision.webSearch = true;
        decision.webSearchMultiPart = isMultiPart(lastMessage.content);
        prepared.messages.push({ role: 'system', content: WEB_ANSWER_GUIDE });
        // Search answers are research: let the model in the plan that is best at research write
        // it (never a free one, they stall on long pages), cheaper ones stay as backups.
        // The Auto Router already picks per prompt, so it stays first.
        const paid = [decision.selected, ...decision.fallbacks].filter((c) => !isFreeModel(c.model.id));
        if (paid.length && !decision.selected.model.autoRouter) {
          const research = (c: (typeof paid)[number]) => c.model.quality.research;
          const best = [...paid].sort((a, b) => research(b) - research(a) || a.estimatedCostUsd - b.estimatedCostUsd)[0];
          decision.selected = best;
          decision.fallbacks = paid.filter((c) => c !== best);
        }
        await this.quota.consumeSearch(quotaSubject);
      } else {
        decision.notice ??= "Today's live web searches are used up, so this answer is from what Leo already knows.";
        prepared.messages.push({ role: 'system', content: WEB_UNAVAILABLE_GUIDE });
      }
    } else if (!prepared.fixedReply) {
      // Everything else: the model decides itself whether the question needs current information
      // (no keyword list can cover every way people ask). Counted only when it actually searches.
      if (await this.quota.canSearch(quotaSubject)) {
        decision.webSearchOnDemand = true;
        prepared.messages.push({ role: 'system', content: WEB_ON_DEMAND_GUIDE });
      } else {
        prepared.messages.push({ role: 'system', content: WEB_UNAVAILABLE_GUIDE });
      }
    }

    if (!user || !dto.conversationId) {
      await this.quota.consume(quotaSubject);
      prepared.messages = toProviderMessages(prepared.messages);
      return prepared;
    }

    const userId = user.id;
    const conversationId = dto.conversationId;
    // upsert avoids a create race when two requests for a new conversation arrive together
    const conversation = await this.prisma.conversation.upsert({
      where: { id: conversationId },
      create: { id: conversationId, title: DEFAULT_TITLE, model: decision.selected.model.id, userId },
      update: {},
    });

    if (conversation.userId !== userId) {
      throw new NotFoundException('Conversation not found');
    }

    await this.quota.consume(quotaSubject);

    const savedUserMessageId = dto.regenerate
      ? await this.prepareRegeneration(conversationId, lastMessage.content)
      : (await this.prisma.message.create({ data: { conversationId, role: 'user', content: lastMessage.content } })).id;
    // The files now belong to this message, so the chat shows them when reopened
    if (savedUserMessageId) await this.attachments.linkToMessage(userId, lastAttachmentIds, savedUserMessageId);

    prepared.conversationId = conversationId;

    // Older parts of a long chat reach the model through its running summary
    const memory = this.memory.contextMessage(conversation.summary);
    if (memory) prepared.messages.splice(1, 0, memory);

    const needsTitle =
      conversation.title === DEFAULT_TITLE ||
      (conversation.title === GREETING_TITLE && !GREETING.test(promptText.trim()));
    if (needsTitle && !dto.regenerate) {
      // Runs in parallel with the main completion so the first token is not delayed
      const titleSource = prepared.fixedReply ? Promise.resolve(ABOUT_TITLE) : this.generateSmartTitle(promptText, requestId);
      prepared.titlePromise = titleSource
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
    }

    prepared.messages = toProviderMessages(prepared.messages);
    return prepared;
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
    return await this.quota.usage({ tier: userTierOf(user), userId: user?.id, ip: clientIp });
  }

  /** Saves what the user was shown (after the identity guard); `result` is absent for the fixed reply. */
  private async saveAssistantMessage(
    conversationId: string,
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
    const prepared = await this.prepareChat(dto, user, clientIp);
    const { decision } = prepared;

    if (prepared.fixedReply) {
      if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.fixedReply);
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
    const reply = sanitizeAnswer(result.content, prepared.userText).content;

    if (prepared.conversationId) {
      await this.saveAssistantMessage(prepared.conversationId, reply, result);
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
      if (prepared.conversationId) await this.saveAssistantMessage(prepared.conversationId, prepared.fixedReply);
      const title = await prepared.titlePromise;
      if (title && !signal?.aborted) yield { type: 'title', title };
      return;
    }

    // Every answer passes through the guard; if the model starts naming what it is, stop it there
    const answerGuard = new LeakGuard();
    const thinkingGuard = new LeakGuard();
    const stopModel = new AbortController();
    const streamSignal = signal ? AbortSignal.any([signal, stopModel.signal]) : stopModel.signal;

    const sources: WebSource[] = [];
    if (decision.webSearch) yield { type: 'status', status: 'searching' };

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
        } else if (ev.type === 'delta') {
          const safe = answerGuard.push(ev.content);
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
      this.trackFailure(prepared, err, startedAt);
      throw this.toHttpError(err);
    }

    const rest = answerGuard.flush();
    if (rest) yield { type: 'chunk', content: rest };
    let shown = answerGuard.text;
    if (answerGuard.tripped) {
      this.logger.warn(`[${decision.requestId}] Answer started describing the model; replaced with the fixed reply`);
      const reply = (shown.trim() ? '\n\n' : '') + identityReply(prepared.userText);
      yield { type: 'chunk', content: reply };
      shown += reply;
    }

    if (result) {
      const leaked = answerGuard.tripped;
      this.tracker.record(prepared.track, decision, { status: result.aborted && !leaked ? 'aborted' : 'success', result });
      this.countSearchIfUsed(prepared, result, sources.length > 0);
      if (prepared.conversationId && shown) {
        // Search answers may carry 【source】 markers; the sources are stored separately
        await this.saveAssistantMessage(prepared.conversationId, shown.replace(/【[^】]*】/g, ''), result, sources);
      }
      if (result.finishReason === 'length' && !result.aborted && !leaked) yield { type: 'truncated' };
    }

    if (!titleSent && !signal?.aborted) {
      const title = await prepared.titlePromise;
      if (title) yield { type: 'title', title };
    }
  }
}
