import {
  Injectable,
  Logger,
  BadRequestException,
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
import { UsageTrackerService, type TrackContext } from '../llm/usage-tracker.service.js';
import { ModelRegistryService } from '../llm/model-registry.service.js';
import { RoutingError } from '../llm/layers/cost-optimizer.service.js';
import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import type { RoutingDecision, UserTier } from '../llm/llm.types.js';
import { QuotaService, type QuotaSubject } from '../quota/quota.service.js';
import { ConversationMemoryService } from './conversation-memory.service.js';

const DEFAULT_TITLE = 'New Chat';
// Title for chats that start with a greeting; replaced once the user asks something real
const GREETING_TITLE = 'General Discussion';
const GREETING = /^(hi+|hello+|hey+|hola|namaste|good\s+(morning|afternoon|evening)|wassup|yo|kaise\s+ho)[\s!.?]*$/i;
const SYSTEM_PROMPT_TOKENS = estimateTokens(SYSTEM_PROMPT);

export interface PreparedChat {
  temperature: number;
  messages: ChatMessage[];
  decision: RoutingDecision;
  track: TrackContext;
  // Only set when the chat is persisted (logged-in user + conversationId)
  conversationId?: string;
  titlePromise?: Promise<string | undefined>;
}

export type StreamEvent =
  | { type: 'meta'; model: string; modelName: string; taskType: string; complexity: string; notice?: string; requestId: string }
  | { type: 'chunk'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'title'; title: string };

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
  ) {}

  getAvailableModels() {
    return [
      { id: AUTO_MODEL, name: 'Leogix Auto', description: 'Picks the most cost-effective model for each message', tier: 'auto' },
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

    const history: ChatMessage[] =
      dto.messages && dto.messages.length > 0
        ? dto.messages.map((m) => ({ role: m.role, content: m.content }))
        : dto.prompt?.trim()
          ? [{ role: 'user', content: dto.prompt }]
          : [];

    const lastMessage = history[history.length - 1];
    if (!lastMessage || lastMessage.role !== 'user') {
      throw new BadRequestException('A user message is required');
    }

    const requestId = randomUUID();
    const userTier = userTierOf(user);
    const track: TrackContext = { requestId, userId: user?.id, conversationId: dto.conversationId, userTier };

    // Daily message limit (guests by IP, users by account) and Pro's monthly budget
    const quotaSubject: QuotaSubject = { tier: userTier, userId: user?.id, ip: clientIp };
    const quota = await this.quota.check(quotaSubject);

    // Layers 1-4: decide which model answers BEFORE generating anything
    let decision: RoutingDecision;
    try {
      decision = await this.router.route({
        requestId,
        messages: history.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        systemPromptTokens: SYSTEM_PROMPT_TOKENS,
        userTier: quota.routingTier,
        pinnedModelId: dto.model && dto.model !== AUTO_MODEL ? dto.model : undefined,
      });
    } catch (err) {
      if (err instanceof RoutingError) this.tracker.record(track, null, { status: 'rejected', errorKind: err.kind });
      throw this.toHttpError(err);
    }
    if (quota.notice && !decision.notice) decision.notice = quota.notice;

    const prepared: PreparedChat = {
      temperature: dto.temperature ?? 0.7,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
      decision,
      track,
    };

    if (!user || !dto.conversationId) {
      await this.quota.consume(quotaSubject);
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

    if (dto.regenerate) {
      await this.prepareRegeneration(conversationId, lastMessage.content);
    } else {
      await this.prisma.message.create({
        data: { conversationId, role: 'user', content: lastMessage.content },
      });
    }

    prepared.conversationId = conversationId;

    // Older parts of a long chat reach the model through its running summary
    const memory = this.memory.contextMessage(conversation.summary);
    if (memory) prepared.messages.splice(1, 0, memory);

    const needsTitle =
      conversation.title === DEFAULT_TITLE ||
      (conversation.title === GREETING_TITLE && !GREETING.test(lastMessage.content.trim()));
    if (needsTitle && !dto.regenerate) {
      // Runs in parallel with the main completion so the first token is not delayed
      prepared.titlePromise = this.generateSmartTitle(lastMessage.content, requestId)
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

    return prepared;
  }

  /**
   * Regenerate = answer the same last question again. The previous answer is replaced, and the
   * user's message is not stored a second time.
   */
  private async prepareRegeneration(conversationId: string, prompt: string) {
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
    await this.prisma.message.create({ data: { conversationId, role: 'user', content: prompt } });
  }

  async usage(user?: AuthUser, clientIp?: string) {
    return await this.quota.usage({ tier: userTierOf(user), userId: user?.id, ip: clientIp });
  }

  private async saveAssistantMessage(conversationId: string, result: GenerationResult) {
    const model = result.candidate.model.id;
    const tokens =
      result.usage.inputTokens !== undefined && result.usage.outputTokens !== undefined
        ? result.usage.inputTokens + result.usage.outputTokens
        : undefined;
    try {
      await this.prisma.message.create({
        data: { conversationId, role: 'assistant', content: result.content, tokens, model },
      });
      await this.prisma.conversation.update({
        where: { id: conversationId },
        data: { model },
      });
      this.memory.refreshInBackground(conversationId);
    } catch (dbErr: any) {
      this.logger.warn(`Could not save assistant message: ${dbErr.message}`);
    }
  }

  async generateChat(dto: ChatRequestDto, user?: AuthUser, clientIp?: string) {
    const prepared = await this.prepareChat(dto, user, clientIp);
    const { decision } = prepared;

    let result: GenerationResult;
    try {
      result = await this.gateway.complete(decision, prepared.messages, { temperature: prepared.temperature });
    } catch (err) {
      this.trackFailure(prepared, err);
      throw this.toHttpError(err);
    }
    this.tracker.record(prepared.track, decision, { status: 'success', result });

    if (prepared.conversationId) {
      await this.saveAssistantMessage(prepared.conversationId, result);
    }

    return {
      reply: result.content,
      model: result.candidate.model.id,
      modelName: result.candidate.model.displayName,
      usage: {
        prompt_tokens: result.usage.inputTokens,
        completion_tokens: result.usage.outputTokens,
        total_tokens:
          result.usage.inputTokens !== undefined && result.usage.outputTokens !== undefined
            ? result.usage.inputTokens + result.usage.outputTokens
            : undefined,
      },
      latencyMs: result.latencyMs,
      finishReason: result.finishReason,
      conversationId: prepared.conversationId,
      title: await prepared.titlePromise,
      notice: decision.notice,
      routing: {
        requestId: decision.requestId,
        taskType: decision.classification.taskType,
        complexity: decision.classification.complexity,
      },
    };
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
    let resolvedTitle: string | undefined;
    // titlePromise never rejects (errors are caught where it is created)
    void prepared.titlePromise?.then((t) => (resolvedTitle = t));

    let result: GenerationResult | undefined;
    try {
      for await (const ev of this.gateway.stream(decision, prepared.messages, { temperature: prepared.temperature, signal })) {
        if (!titleSent && resolvedTitle) {
          titleSent = true;
          yield { type: 'title', title: resolvedTitle };
        }
        if (ev.type === 'model') {
          yield {
            type: 'meta',
            model: ev.candidate.model.id,
            modelName: ev.candidate.model.displayName,
            taskType: decision.classification.taskType,
            complexity: decision.classification.complexity,
            notice: decision.notice,
            requestId: decision.requestId,
          };
        } else if (ev.type === 'delta') {
          yield { type: 'chunk', content: ev.content };
        } else if (ev.type === 'reasoning') {
          yield { type: 'reasoning', content: ev.content };
        } else {
          result = ev.result;
        }
      }
    } catch (err) {
      this.trackFailure(prepared, err, startedAt);
      throw this.toHttpError(err);
    }

    if (result) {
      this.tracker.record(prepared.track, decision, { status: result.aborted ? 'aborted' : 'success', result });
      if (prepared.conversationId && result.content) {
        await this.saveAssistantMessage(prepared.conversationId, result);
      }
    }

    if (!titleSent && !signal?.aborted) {
      const title = await prepared.titlePromise;
      if (title) yield { type: 'title', title };
    }
  }
}
