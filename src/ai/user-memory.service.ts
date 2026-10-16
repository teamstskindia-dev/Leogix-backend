import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';

const MAX_MEMORIES = 40;
const MAX_LENGTH = 200;

/** Clear "remember / forget / call me / my name is" messages: always checked, even when short. */
const WORTH_REMEMBERING = new RegExp(
  [
    String.raw`\b(remember|don'?t forget|keep in mind|note that|from now on|going forward|always|never|forget (that|it|this|what)|stop calling)\b`,
    String.raw`\b(call me|address me|my name is|my name'?s|i am an? |i'?m an? |i work|i study|i live|i'?m from|i prefer|i like|i love|i hate|i don'?t like|my (wife|husband|son|daughter|kids?|mom|dad|partner|birthday|company|team|startup|project|job|boss|goal)s?)\b`,
    String.raw`\b(yaad rakh|yaad rakhna|yaad rakho|bhool jao|bhool ja|mat bhoolna|aage se|hamesha|kabhi mat|mujhe .{0,25}\b(bulao|bulana|bolo|bolna|kaho|kehna)|mera naam|meri (company|beti|wife|biwi|job)|mera (beta|project|business|birthday|kaam)|main .{0,30}\b(hoon|hu|karta|karti|padhta|padhti))\b`,
    'याद रख|मेरा नाम|मुझे .{0,20}(बुलाओ|बुलाना|कहो)|भूल जाओ',
  ].join('|'),
  'i',
);

export interface MemoryItem {
  id: string;
  content: string;
  createdAt: Date;
}

/**
 * Long-term memory per user, shared by all their chats (like ChatGPT's memory): facts and
 * preferences such as "Wants to be called buddy". Learned in the background from messages that
 * look memorable; always given to the model; the user can see and delete every item.
 */
@Injectable()
export class UserMemoryService {
  private readonly logger = new Logger(UserMemoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: OpenRouterClient,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
  ) {}

  /**
   * People introduce themselves in endless ways ("this side Amit", "Amit here", "main Amit"), so every
   * real message is checked (one tiny background call). Only bare greetings and one-word replies are
   * skipped, unless they clearly ask to remember something.
   */
  static isWorthChecking(text: string) {
    const t = text.trim();
    if (WORTH_REMEMBERING.test(t)) return true;
    const words = t.split(/\s+/).filter(Boolean).length;
    if (words < 3) return false;
    return !/^(hi+|hello+|hey+|ok(ay)?|thanks?|thank you|good (morning|night|evening)|bye)[\s!.?]*$/i.test(t);
  }

  async list(userId: string): Promise<MemoryItem[]> {
    return await this.prisma.userMemory.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      take: MAX_MEMORIES,
      select: { id: true, content: true, createdAt: true },
    });
  }

  async remove(userId: string, id: string) {
    const res = await this.prisma.userMemory.deleteMany({ where: { id, userId } });
    if (res.count === 0) throw new NotFoundException('Memory not found');
    return { id, deleted: true };
  }

  async clear(userId: string) {
    const res = await this.prisma.userMemory.deleteMany({ where: { userId } });
    return { deleted: res.count };
  }

  /** System message with what Leo knows about the user, or nothing. */
  contextMessage(memories: MemoryItem[]) {
    if (memories.length === 0) return undefined;
    return {
      role: 'system' as const,
      content:
        'What you remember about this user from earlier conversations. Follow these naturally in every reply ' +
        '(e.g. the name they want to be called, their preferences); only list them if the user asks what you remember:\n' +
        memories.map((m) => `- ${m.content}`).join('\n'),
    };
  }

  /** Fire-and-forget: update the memory from one user message. Never throws. */
  learnInBackground(userId: string, userText: string) {
    if (!UserMemoryService.isWorthChecking(userText)) return;
    void this.learn(userId, userText).catch((err: any) =>
      this.logger.warn(`Could not update memory for ${userId}: ${err?.message}`),
    );
  }

  async learn(userId: string, userText: string): Promise<{ added: number; removed: number }> {
    if (!this.client.isConfigured()) return { added: 0, removed: 0 };
    const existing = await this.list(userId);

    const res = await this.client.complete({
      requestId: `memory:${userId}`,
      model: process.env.MEMORY_MODEL || this.routingConfig.classifier.llmModel,
      maxTokens: 300,
      temperature: 0,
      jsonMode: true,
      timeoutMs: 15_000,
      messages: [
        {
          role: 'system',
          content:
            'You maintain the long-term memory an AI assistant keeps about its user across chats. Read the user\'s new ' +
            'message and decide what to change. Remember only lasting facts and preferences that will matter in future ' +
            'chats: the name or nickname they want to be called, how they like answers (language, tone, length), their ' +
            'profession, studies, location, projects, goals, and important people. Do not store one-off task details, ' +
            'questions, opinions about the current answer, passwords, OTPs, card or bank numbers, or health details ' +
            'unless the user explicitly asks you to remember them. If the user asks to forget something, or a new fact ' +
            'replaces an old one, remove the old item. Write each new item as one short sentence in English, third ' +
            'person, under 20 words (e.g. "Wants to be called \'buddy\'."). Reply with JSON only: ' +
            '{"add": [string], "remove": [id]}. Use empty arrays when nothing should change.',
        },
        {
          role: 'user',
          content:
            `Current memory:\n${existing.length ? existing.map((m) => `[${m.id}] ${m.content}`).join('\n') : '(empty)'}\n\n` +
            `New message from the user:\n${userText.slice(0, 2000)}`,
        },
      ],
    });

    const parsed = JSON.parse(res.content.replace(/^```(json)?|```$/g, '').trim());
    const remove: string[] = Array.isArray(parsed.remove)
      ? parsed.remove.filter((id: unknown) => typeof id === 'string' && existing.some((m) => m.id === id))
      : [];
    const add: string[] = Array.isArray(parsed.add)
      ? parsed.add
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 2)
          .map((s: string) => s.trim().slice(0, MAX_LENGTH))
          .filter((s: string) => !existing.some((m) => m.content.toLowerCase() === s.toLowerCase()))
      : [];

    if (remove.length) await this.prisma.userMemory.deleteMany({ where: { userId, id: { in: remove } } });
    const room = MAX_MEMORIES - (existing.length - remove.length);
    const toAdd = add.slice(0, Math.max(0, room));
    if (toAdd.length) await this.prisma.userMemory.createMany({ data: toAdd.map((content) => ({ userId, content })) });
    return { added: toAdd.length, removed: remove.length };
  }
}
