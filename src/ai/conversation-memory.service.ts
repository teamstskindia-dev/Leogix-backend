import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';

import { CLIENT_HISTORY_WINDOW } from './history-window.js';

// How many earlier messages reach the model with each message (prepareChat trims to it); anything
// older is only "remembered" through the conversation summary
export { CLIENT_HISTORY_WINDOW };
/** Fold older messages into the summary in batches, so it's one cheap call every few turns. */
const SUMMARY_BATCH = 4;
const MAX_SUMMARY_CHARS = 2000;
const MAX_CHARS_PER_MESSAGE = 1500;

/**
 * Long-chat memory: messages that fall out of the window the client sends are folded into a short
 * running summary (one call to the cheapest model). The summary is given to the model on every
 * later message, so reopening an old chat still answers with its full context.
 */
@Injectable()
export class ConversationMemoryService {
  private readonly logger = new Logger(ConversationMemoryService.name);
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: OpenRouterClient,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
  ) {}

  /** System message carrying what was discussed before the visible history, if anything. */
  contextMessage(summary: string | null | undefined) {
    if (!summary?.trim()) return undefined;
    return {
      role: 'system' as const,
      content:
        'Summary of the earlier part of this conversation (older messages are not shown). ' +
        'Use it as context; do not mention that you were given a summary.\n\n' +
        summary.trim(),
    };
  }

  /** Fire-and-forget after an answer is saved; never throws. */
  refreshInBackground(conversationId: string) {
    if (this.inFlight.has(conversationId)) return;
    this.inFlight.add(conversationId);
    void this.refresh(conversationId)
      .catch((err: any) => this.logger.warn(`Could not update summary for ${conversationId}: ${err?.message}`))
      .finally(() => this.inFlight.delete(conversationId));
  }

  async refresh(conversationId: string): Promise<boolean> {
    if (this.routingConfig.freeMode || !this.client.isConfigured()) return false;

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { summary: true, summarizedCount: true },
    });
    if (!conversation) return false;

    const total = await this.prisma.message.count({ where: { conversationId } });
    // Messages the client no longer sends with each request, plus the next few about to leave the
    // window: folded in batches, so without that margin up to SUMMARY_BATCH - 1 messages would be
    // in neither the window nor the summary for a while
    const outOfWindow = Math.max(0, total - (CLIENT_HISTORY_WINDOW - SUMMARY_BATCH));
    if (outOfWindow - conversation.summarizedCount < SUMMARY_BATCH) return false;

    const toFold = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      skip: conversation.summarizedCount,
      take: outOfWindow - conversation.summarizedCount,
      select: { role: true, content: true },
    });
    if (toFold.length === 0) return false;

    const transcript = toFold
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, MAX_CHARS_PER_MESSAGE)}`)
      .join('\n\n');

    const res = await this.client.complete({
      requestId: `summary:${conversationId}`,
      model: process.env.SUMMARY_MODEL || this.routingConfig.classifier.llmModel,
      maxTokens: 600,
      temperature: 0.2,
      timeoutMs: 20_000,
      messages: [
        {
          role: 'system',
          content:
            'You maintain the memory of a chat between a user and an AI assistant. Update the summary with the new messages. ' +
            'Keep: what the user is working on, their goals, decisions made, key facts, names, numbers, code or file names, ' +
            'preferences, and open questions. Drop small talk. Write compact bullet points in English, under 250 words. ' +
            'Output only the updated summary.',
        },
        {
          role: 'user',
          content: `Current summary:\n${conversation.summary?.trim() || '(none yet)'}\n\nNew messages:\n${transcript}`,
        },
      ],
    });

    const summary = res.content.trim().slice(0, MAX_SUMMARY_CHARS);
    if (!summary) return false;

    // Only advance if nobody else did in the meantime
    const updated = await this.prisma.conversation.updateMany({
      where: { id: conversationId, summarizedCount: conversation.summarizedCount },
      data: { summary, summarizedCount: conversation.summarizedCount + toFold.length },
    });
    return updated.count === 1;
  }
}
