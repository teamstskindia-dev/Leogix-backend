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
    // "this side Amit", "Amit here, from Pune", "mujhe short answers pasand hain"
    String.raw`\b(this side|myself)\b|^\s*[a-z][a-z.'-]{1,29}\s+here\b|\bpasand\b`,
    'याद रख|मेरा नाम|मुझे .{0,20}(बुलाओ|बुलाना|कहो)|भूल जाओ',
  ].join('|'),
  'i',
);

const MEMORY_GUIDE = `You maintain the long-term memory an AI assistant (named Leo) keeps about its user across chats. Read the user's new message and decide what to add or remove.

Remember lasting facts and preferences that matter in future chats:
- the user's name, and the name or nickname they want Leo to call them
- how they like answers (language, tone, length, format)
- profession, experience, studies, location, company, projects, goals, important people

Rules:
- A word the user uses to address Leo ("hi dost", "hey bro", "thanks buddy") is NOT a request to be called that. Only "call me X", "mujhe X bulao", "you can call me X" and similar mean the user wants to be called X.
- Don't store questions, one-off tasks, small talk, opinions about the current answer, passwords, OTPs, card or bank numbers, or health details unless the user explicitly asks to remember them.
- If a new fact replaces an old one (a new nickname, a new city), remove the old item's id and add the new one. If the user asks to forget something, remove it.
- Write each new item as one short English sentence in the third person, under 20 words.

Examples
Message: "Hey my name is Akshay, u can call me dude. I am a software engineer with 3 years experience"
→ {"add": ["User's name is Akshay.", "Wants to be called 'dude'.", "Is a software engineer with 3 years of experience."], "remove": []}
Message: "this side Amit" → {"add": ["User's name is Amit."], "remove": []}
Message: "hi dost how r u" → {"add": [], "remove": []}
Message: "u can call me buddy" (memory has [m1] Wants to be called 'dude'.) → {"add": ["Wants to be called 'buddy'."], "remove": ["m1"]}

Reply with JSON only: {"add": [string], "remove": [id]}.`;

const NAME = String.raw`([A-Za-z][A-Za-z.'-]{1,29})`;
const NOT_A_NAME = /^(a|an|the|not|so|very|here|fine|good|ok|okay|going|from|in|at|on|also|just|really|software|developer|engineer|student|working|trying|new|back|tired|busy|sorry|hungry|happy)$/i;

/** "my name is X", "this side X", "mera naam X", "call me X", "mujhe X bulao": captured without a model. */
export function explicitFacts(text: string): string[] {
  const facts: string[] = [];
  const name =
    text.match(new RegExp(String.raw`\b(?:my name is|my name's|myself|this side|mera naam|mera name)\s+${NAME}`, 'i'))?.[1] ??
    text.match(new RegExp(String.raw`\b${NAME}\s+(?:this side|here)\b(?![\s\S]*\?)`, 'i'))?.[1];
  if (name && !NOT_A_NAME.test(name)) facts.push(`User's name is ${name[0].toUpperCase()}${name.slice(1)}.`);
  const nick =
    text.match(new RegExp(String.raw`\b(?:call me|address me as|you can call me|u can call me)\s+${NAME}`, 'i'))?.[1] ??
    text.match(new RegExp(String.raw`\bmujhe\s+${NAME}\s+(?:naam se\s+)?(?:bulao|bulana|bolo|bolna|kaho)\b`, 'i'))?.[1];
  if (nick && !NOT_A_NAME.test(nick)) facts.push(`Wants to be called '${nick.toLowerCase()}'.`);
  return facts;
}

/** Whether one of these memory sentences already covers the fact (same name / nickname). */
function mentions(items: string[], fact: string) {
  const key = fact.match(/(?:name is |called ')([^'.]+)/i)?.[1]?.toLowerCase();
  return !!key && items.some((s) => s.toLowerCase().includes(key));
}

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
   * Whether a message is worth one background model call to update the memory.
   * MEMORY_LEARN_MODE=explicit (default): only messages that look like a fact or preference about
   * the user (name, "call me", "remember", "I work…", "mera naam…"), so ordinary questions cost no
   * extra call. MEMORY_LEARN_MODE=all: every real message (only greetings and one-word replies are
   * skipped); catches more ways of saying things, at one extra call per message.
   */
  static isWorthChecking(text: string, mode = process.env.MEMORY_LEARN_MODE) {
    const t = text.trim();
    if (WORTH_REMEMBERING.test(t)) return true;
    if (mode !== 'all') return false;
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
        'What you remember about this user from earlier conversations. Follow these naturally in every reply, like a friend ' +
        '(e.g. the name they want to be called, their preferences); only list them if the user asks what you remember. ' +
        // Every answer opened with "Hello <name>," (15 Dec 2026): extra words on every reply
        'Use their name only now and then, never as an opening greeting ("Hello <name>,") unless they greeted you. ' +
        'Never say "stored", "saved", "record", "data" or "database":\n' +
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
      // A capable model: a cheap one missed names and confused "hi dost" with a nickname request
      model: process.env.MEMORY_MODEL || (this.routingConfig.freeMode ? this.routingConfig.classifier.llmModel : 'anthropic/claude-haiku-5.5'),
      maxTokens: 300,
      temperature: 0,
      timeoutMs: 15_000,
      messages: [
        { role: 'system', content: MEMORY_GUIDE },
        {
          role: 'user',
          content:
            `Current memory:\n${existing.length ? existing.map((m) => `[${m.id}] ${m.content}`).join('\n') : '(empty)'}\n\n` +
            `New message from the user:\n${userText.slice(0, 2000)}`,
        },
      ],
    });

    const json = res.content.slice(res.content.indexOf('{'), res.content.lastIndexOf('}') + 1);
    const parsed = JSON.parse(json || '{}');
    const remove: string[] = Array.isArray(parsed.remove)
      ? parsed.remove.filter((id: unknown) => typeof id === 'string' && existing.some((m) => m.id === id))
      : [];
    const fromModel: string[] = Array.isArray(parsed.add)
      ? parsed.add.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 2)
      : [];
    // Safety net: an explicit "my name is X" / "this side X" / "call me X" is never lost
    const add = [...fromModel, ...explicitFacts(userText).filter((f) => !mentions([...fromModel, ...existing.map((m) => m.content)], f))]
      .map((s: string) => s.trim().slice(0, MAX_LENGTH))
      .filter((s: string, i, all) => all.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i)
      .filter((s: string) => !existing.some((m) => m.content.toLowerCase() === s.toLowerCase()));

    if (remove.length) await this.prisma.userMemory.deleteMany({ where: { userId, id: { in: remove } } });
    const room = MAX_MEMORIES - (existing.length - remove.length);
    const toAdd = add.slice(0, Math.max(0, room));
    if (toAdd.length) await this.prisma.userMemory.createMany({ data: toAdd.map((content) => ({ userId, content })) });
    return { added: toAdd.length, removed: remove.length };
  }
}
