import { BadRequestException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { AiService, conversationContext, followUpSubject, isLeoPicture, newestPictures, recentContext, userTierOf, withEarlierContext, withPictureNote } from './ai.service.js';

// GIFs are made from the clip with ffmpeg; the tests decide what the conversion returns
const gifMock = vi.hoisted(() => ({ videoToGif: vi.fn(async () => Buffer.from('GIF89a')) }));
vi.mock('../videos/gif.js', () => gifMock);
// The first frame of Leo's clip (ffmpeg on the real file): a fixed picture in these tests; the
// clip's own sound put on a new clip: a marked file
vi.mock('../videos/video-frames.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../videos/video-frames.js')>()),
  firstFrame: vi.fn(async () => 'data:image/jpeg;base64,FIRST'),
  withSoundOf: vi.fn(async (video: Buffer) => Buffer.concat([video, Buffer.from('+old sound')])),
}));
import { firstFrame, withSoundOf } from '../videos/video-frames.js';
import { IMAGE_MODELS_BY_STYLE } from '../images/image-models.js';
import { CORE_SYSTEM_PROMPT, GREETING_SYSTEM_PROMPT, SYSTEM_PROMPT } from './models.js';
import { RoutingError } from '../llm/layers/cost-optimizer.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { ConversationMemoryService } from './conversation-memory.service.js';
import { UserMemoryService } from './user-memory.service.js';

const OWNER = { id: 'user-owner', email: 'o@x.com', name: 'O', avatarUrl: null, role: 'user', plan: 'free', createdAt: new Date() };
const OTHER = 'user-other';
const CONV_ID = '6f1c1f4e-8a6a-4f4e-9c55-2c1f6c1b8a10';

/** A message's text, plain or in parts (cache breakpoints split the system message into parts). */
const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : (content as any[]).filter((p) => p.type === 'text').map((p) => p.text).join('\n\n');
/** The instructions at the top. */
const systemOf = (prepared: { messages: any[] }) => textOf(prepared.messages[0].content);
/** The note from Ask Leo that comes with the latest user message ('' if none). */
const noteOf = (prepared: { messages: any[] }) =>
  /<ask_leo_note>\n([\s\S]*?)\n<\/ask_leo_note>/.exec(textOf(prepared.messages.at(-1).content))?.[1] ?? '';
/** The user's own words in the latest message, without the note. */
const userTextOf = (prepared: { messages: any[] }) =>
  textOf(prepared.messages.at(-1).content).replace(/^<ask_leo_note>[\s\S]*?<\/ask_leo_note>(\n\n)?/, '');
/** Everything the model is told besides the chat: the instructions and the note. */
const toldOf = (prepared: { messages: any[] }) => `${systemOf(prepared)}\n${noteOf(prepared)}`;

const fakeDecision = {
  requestId: 'req-1',
  classification: { taskType: 'general', complexity: 'low' },
  selected: { model: { id: 'openai/gpt-oss-20b', displayName: 'GPT-OSS 20B' } },
  fallbacks: [],
  candidates: [],
} as any;

function makePrisma(existingOwner: string = OWNER.id, title = 'New Chat', summary: string | null = null) {
  return {
    conversation: {
      upsert: vi.fn().mockResolvedValue({ id: CONV_ID, userId: existingOwner, title, summary }),
      update: vi.fn().mockResolvedValue({}),
    },
    videoJob: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    message: {
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
  };
}

function makeService(prisma = makePrisma(), routeImpl?: () => Promise<any>) {
  const router = { route: vi.fn(routeImpl ?? (async () => ({ ...fakeDecision }))) };
  const gateway = { isConfigured: () => true, complete: vi.fn(), stream: vi.fn() };
  const tracker = { record: vi.fn(), recordImage: vi.fn(), recordVideo: vi.fn() };
  const quota = {
    check: vi.fn(async (subject: { tier: string }) => ({ routingTier: subject.tier })),
    consume: vi.fn().mockResolvedValue(undefined),
    canSearch: vi.fn().mockResolvedValue(true),
    consumeSearch: vi.fn().mockResolvedValue(undefined),
    reserveMedia: vi.fn(async (_s: unknown, kind: string) => `${kind}:key`),
    releaseMedia: vi.fn().mockResolvedValue(undefined),
  };
  const registry = { getModels: () => [] };
  const client = { isConfigured: () => false, complete: vi.fn() };
  // Long-term memory: the real formatting, with storage and learning faked
  const memoryFormatter = new UserMemoryService({} as any, client as any, loadRoutingConfig({}));
  const userMemory = {
    list: vi.fn().mockResolvedValue([]),
    contextMessage: (m: any[]) => memoryFormatter.contextMessage(m),
    learnInBackground: vi.fn(),
  };
  const attachments = {
    findOwned: vi.fn(),
    buildModelInput: vi.fn(),
    linkToMessage: vi.fn().mockResolvedValue(undefined),
    latestGeneratedImages: vi.fn().mockResolvedValue([]),
    latestUserImages: vi.fn().mockResolvedValue([]),
    latestGeneratedVideo: vi.fn().mockResolvedValue(undefined),
    previousVideo: vi.fn().mockResolvedValue(undefined),
    generatedReplies: vi.fn().mockResolvedValue([]),
    imageDataUrls: vi.fn().mockResolvedValue([]),
    createGenerated: vi.fn().mockResolvedValue({ id: 'img-1', name: 'leo-photo.png', kind: 'image', mimeType: 'image/png', size: 10 }),
  };
  const images = {
    isConfigured: () => true,
    plan: vi.fn().mockResolvedValue({ style: 'photo', aspectRatio: '1:1', prompt: 'a cat', reply: "Here's your image!", blocked: false, method: 'llm' }),
    generate: vi.fn().mockResolvedValue({ data: Buffer.from('x'), mediaType: 'image/png', model: { id: 'google/gemini-nano-banana-2.1', name: 'Nano Banana 2.1' }, costUsd: 0.039, latencyMs: 9000, fallbackCount: 0 }),
    modelsToTry: vi.fn().mockReturnValue([{ id: 'google/gemini-nano-banana-2.1', estCostUsd: 0.037 }]),
    intent: vi.fn().mockResolvedValue(null),
    solveFirst: vi.fn().mockResolvedValue(false),
  };
  const videos = {
    isConfigured: () => true,
    plan: vi.fn().mockResolvedValue({ aspectRatio: '16:9', seconds: 5, audio: false, prompt: 'a kitten', reply: "Here's your video!", blocked: false, method: 'llm' }),
    modelsToTry: vi.fn().mockReturnValue([{ id: 'x-ai/grok-imagine-video-1.5-lite', usdPerSecond: 0.03 }]),
    generate: vi.fn().mockResolvedValue({ data: Buffer.from('v'), mediaType: 'video/mp4', model: { id: 'x-ai/grok-imagine-video-1.5-lite', name: 'Grok Lite' }, seconds: 5, costUsd: 0.15, latencyMs: 30000, fallbackCount: 0 }),
  };
  // Chats outside a project unless a test says otherwise
  const projects = { contextFor: vi.fn().mockResolvedValue(undefined), ownedId: vi.fn().mockResolvedValue(undefined) };
  const service = new AiService(
    prisma as any,
    router as any,
    gateway as any,
    tracker as any,
    registry as any,
    client as any,
    loadRoutingConfig({}),
    quota as any,
    new ConversationMemoryService(prisma as any, client as any, loadRoutingConfig({})),
    userMemory as any,
    attachments as any,
    images as any,
    videos as any,
    projects as any,
  );
  vi.spyOn(service, 'generateSmartTitle').mockResolvedValue('Test Title');
  return { service, router, gateway, tracker, prisma, quota, userMemory, attachments, images, videos, projects };
}

describe('AiService long-term memory (across chats)', () => {
  it('tells the model what it remembers about a logged-in user, in every new chat', async () => {
    const { service, userMemory } = makeService();
    userMemory.list.mockResolvedValue([{ id: 'm1', content: "Wants to be called 'buddy'.", createdAt: new Date() }]);
    const prepared = await service.prepareChat({ prompt: 'hello' }, OWNER as any);
    expect(systemOf(prepared)).toContain('buddy');
  });

  it('passes each message to the memory learner, and skips guests', async () => {
    const { service, userMemory } = makeService();
    await service.prepareChat({ prompt: 'mujhe buddy bulao' }, OWNER as any);
    expect(userMemory.learnInBackground).toHaveBeenCalledWith(OWNER.id, 'mujhe buddy bulao');
    await service.prepareChat({ prompt: 'call me buddy' });
    expect(userMemory.learnInBackground).toHaveBeenCalledTimes(1);
  });
});

describe('AiService long-chat memory and titles', () => {
  const ask = (content: string) => ({ conversationId: CONV_ID, messages: [{ role: 'user' as const, content }] });

  it('gives the model the summary of older messages after the system prompt, and the date with the message', async () => {
    const { service } = makeService(makePrisma(OWNER.id, 'Trip Plan', '- User is planning a Goa trip in May'));
    const prepared = await service.prepareChat(ask('what was my budget?'), OWNER as any);
    const system = systemOf(prepared);
    expect(system.startsWith(CORE_SYSTEM_PROMPT)).toBe(true);
    expect(system.indexOf('Goa trip')).toBeGreaterThan(CORE_SYSTEM_PROMPT.length);
    // The date changes every minute: it comes after everything that can be cached
    expect(system).not.toContain('Current date and time');
    expect(noteOf(prepared)).toMatch(/^Current date and time for the user: /);
    expect(userTextOf(prepared)).toBe('what was my budget?');
  });

  it('adds nothing when the chat has no summary yet', async () => {
    const { service } = makeService(makePrisma(OWNER.id, 'Trip Plan'));
    const prepared = await service.prepareChat(ask('hello again'), OWNER as any);
    expect(prepared.messages.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(systemOf(prepared)).not.toContain('Summary of the earlier part');
    expect(prepared.titlePromise).toBeUndefined();
  });

  it('replaces the greeting title once the user asks something real', async () => {
    const { service } = makeService(makePrisma(OWNER.id, 'General Discussion'));
    expect((await service.prepareChat(ask('hii'), OWNER as any)).titlePromise).toBeUndefined();
    const prepared = await service.prepareChat(ask('help me fix a React hydration error'), OWNER as any);
    await expect(prepared.titlePromise).resolves.toBe('Test Title');
  });
});

describe('AiService.prepareChat', () => {
  it('always prepends the server system prompt', async () => {
    const { service } = makeService();
    const prepared = await service.prepareChat({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'how much RAM do I need?' },
      ],
    });
    // One system message, then the turns in strict alternation; today's date comes with the latest message
    expect(prepared.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(systemOf(prepared).startsWith(CORE_SYSTEM_PROMPT)).toBe(true);
    expect(noteOf(prepared)).toMatch(/^Current date and time for the user: /);
    expect(userTextOf(prepared)).toBe('how much RAM do I need?');
    expect(prepared.temperature).toBeUndefined();
  });

  it('sends one system message and strictly alternating turns, even from messy history', async () => {
    const { service } = makeService();
    const prepared = await service.prepareChat({
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'what is RAM' },
        { role: 'user', content: 'what is RAM?' },
        { role: 'assistant', content: 'RAM is memory.' },
        { role: 'assistant', content: 'It is fast.' },
        { role: 'user', content: 'and ROM' },
      ],
    });
    expect(prepared.messages).toEqual([
      expect.objectContaining({ role: 'system' }),
      { role: 'user', content: 'what is RAM\n\nwhat is RAM?' },
      { role: 'assistant', content: 'RAM is memory.\n\nIt is fast.' },
      expect.objectContaining({ role: 'user' }),
    ]);
    expect(userTextOf(prepared)).toBe('and ROM');
  });

  // Dec 2026: from the 7th message on, history was ~16k of every message's input tokens
  const longChat = (exchanges: number) => ({
    messages: [
      ...Array.from({ length: exchanges }, (_, i) => [
        { role: 'user' as const, content: `question ${i}` },
        { role: 'assistant' as const, content: `answer ${i}: ` + 'One more detail of this answer. '.repeat(100) },
      ]).flat(),
      { role: 'user' as const, content: 'and the last question' },
    ],
  });
  const cachedTurns = (prepared: { messages: any[] }) =>
    prepared.messages.slice(1).flatMap((m, i) => (typeof m.content !== 'string' && m.content.some((p: any) => p.cache_control) ? [i + 1] : []));

  it("sends the model (and the router) the last 10 messages, Leo's older replies shortened", async () => {
    const { service, router } = makeService();
    const prepared = await service.prepareChat(longChat(15));
    expect(prepared.messages).toHaveLength(12);
    expect(prepared.messages[1]).toEqual({ role: 'user', content: 'question 10' });
    const replies = prepared.messages.filter((m) => m.role === 'assistant').map((m) => textOf(m.content));
    expect(replies.slice(0, 3).every((r) => r.length < 1300 && r.endsWith('\n…'))).toBe(true);
    expect(replies.slice(-2).every((r) => r.length > 3000)).toBe(true);
    expect((router.route.mock.calls[0] as any[])[0].messages).toHaveLength(11);
  });

  it('marks the start of a short chat for caching, but not once its start is cut off (it changes every message then)', async () => {
    const { service } = makeService();
    const short = await service.prepareChat(longChat(4));
    // Leo's third-newest reply: the newest one the next message sends again unchanged (already shortened)
    expect(cachedTurns(short)).toEqual([4]);
    expect(textOf(short.messages[4].content)).toMatch(/^answer 1: [\s\S]*\n…$/);
    expect(cachedTurns(await service.prepareChat(longChat(6)))).toEqual([]);
  });

  it('rejects requests whose last message is not from the user', async () => {
    const { service } = makeService();
    await expect(service.prepareChat({ messages: [{ role: 'assistant', content: 'x' }] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.prepareChat({})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('runs the router with the user tier and treats "auto" as unpinned', async () => {
    const { service, router } = makeService();
    await service.prepareChat({ prompt: 'hello', model: 'auto' }, OWNER as any);
    expect((router.route.mock.calls[0] as any[])[0]).toMatchObject({ userTier: 'free', pinnedModelId: undefined });
    await service.prepareChat({ prompt: 'hello', model: 'openai/gpt-oss-120b' });
    expect((router.route.mock.calls[1] as any[])[0]).toMatchObject({ userTier: 'guest', pinnedModelId: 'openai/gpt-oss-120b' });
  });

  it('routes before persisting: a rejected route stores nothing and is tracked', async () => {
    const prisma = makePrisma();
    const { service, tracker } = makeService(prisma, async () => {
      throw new RoutingError('over_budget', 'too big');
    });
    const err = await service.prepareChat({ prompt: 'hello', conversationId: CONV_ID }, OWNER as any).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(402);
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(tracker.record.mock.calls[0][2]).toMatchObject({ status: 'rejected', errorKind: 'over_budget' });
  });

  it('does not persist anything for guests, even with a conversationId', async () => {
    const prisma = makePrisma();
    const { service } = makeService(prisma);
    const prepared = await service.prepareChat({ prompt: 'hello', conversationId: CONV_ID });
    expect(prepared.conversationId).toBeUndefined();
    expect(prisma.conversation.upsert).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('blocks writing into another user conversation', async () => {
    const prisma = makePrisma(OTHER);
    const { service } = makeService(prisma);
    await expect(service.prepareChat({ prompt: 'hello', conversationId: CONV_ID }, OWNER as any)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('creates the conversation for its owner and stores the user message', async () => {
    const prisma = makePrisma(OWNER.id);
    const { service } = makeService(prisma);
    const prepared = await service.prepareChat({ prompt: 'hello there', conversationId: CONV_ID }, OWNER as any);

    expect(prisma.conversation.upsert.mock.calls[0][0].create.userId).toBe(OWNER.id);
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: { conversationId: CONV_ID, role: 'user', content: 'hello there' },
    });
    expect(prepared.conversationId).toBe(CONV_ID);
    await expect(prepared.titlePromise).resolves.toBe('Test Title');
  });
});

describe('AiService greetings ("hi", "kese ho")', () => {
  const memories = [
    { id: 'm1', content: "User's name is Asha.", createdAt: new Date() },
    { id: 'm2', content: 'Is a software engineer working on a React dashboard.', createdAt: new Date() },
  ];
  const chat = (last: string) => ({
    conversationId: CONV_ID,
    messages: [
      { role: 'user' as const, content: 'explain closures in JavaScript' },
      { role: 'assistant' as const, content: 'A closure is a function that keeps access to its outer scope...' },
      { role: 'user' as const, content: last },
    ],
  });

  it('answers a greeting with the short prompt, the name it should use and only the greeting itself', async () => {
    const { service, router, userMemory } = makeService(makePrisma(OWNER.id, 'Closures', '- User is learning JavaScript closures'));
    userMemory.list.mockResolvedValue(memories);
    const prepared = await service.prepareChat({ ...chat('kese ho'), timeZone: 'Asia/Kolkata' }, OWNER as any);

    expect(prepared.messages.map((m) => m.role)).toEqual(['system', 'user']);
    const system = systemOf(prepared);
    expect(system.startsWith(GREETING_SYSTEM_PROMPT)).toBe(true);
    expect(system).toContain("User's name is Asha.");
    expect(noteOf(prepared)).toMatch(/^Current date and time for the user: [^\n]*$/);
    // Not sent for a greeting: the full prompt, other memories, the chat summary, earlier turns, search guides
    expect(system).not.toContain(SYSTEM_PROMPT.slice(0, 60));
    expect(system).not.toContain('React dashboard');
    expect(system).not.toContain('closures');
    expect(toldOf(prepared)).not.toContain('web search');
    expect(userTextOf(prepared)).toBe('kese ho');
    expect(prepared.decision.webSearch).toBeFalsy();
    expect(prepared.decision.webSearchOnDemand).toBeFalsy();
    // The router prices the short request, not the full one
    const routed = (router.route.mock.calls[0] as any[])[0];
    expect(routed.messages).toEqual([{ role: 'user', content: 'kese ho' }]);
    expect(routed.systemPromptTokens).toBeLessThan(250);
    // The short prompt is a fraction of the full one
    expect(GREETING_SYSTEM_PROMPT.length * 5).toBeLessThan(SYSTEM_PROMPT.length);
  });

  it('keeps the full prompt, memories and chat for anything that is more than a greeting', async () => {
    const { service, userMemory } = makeService(makePrisma(OWNER.id, 'Closures', '- User is learning JavaScript closures'));
    userMemory.list.mockResolvedValue(memories);
    const prepared = await service.prepareChat(chat('hi, give me one more example'), OWNER as any);
    const system = systemOf(prepared);
    expect(system.startsWith(CORE_SYSTEM_PROMPT)).toBe(true);
    expect(system).toContain('React dashboard');
    expect(system).toContain('closures');
    expect(prepared.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  // Leo said the user's name in almost every reply (26 Dec 2026): mid-chat it isn't sent
  it('mid-chat: sends the other memories but not the name', async () => {
    const { service, userMemory } = makeService(makePrisma(OWNER.id));
    userMemory.list.mockResolvedValue(memories);
    const system = systemOf(await service.prepareChat(chat('now explain promises'), OWNER as any));
    expect(system).toContain('React dashboard');
    expect(system).not.toContain('Asha');
  });

  it('sends the name in the first reply of a new chat and when asked about it mid-chat', async () => {
    const { service, userMemory } = makeService(makePrisma(OWNER.id));
    userMemory.list.mockResolvedValue(memories);
    const first = await service.prepareChat({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'explain promises' }] }, OWNER as any);
    expect(systemOf(first)).toContain("User's name is Asha.");
    expect(systemOf(first)).toContain('React dashboard');
    const asked = await service.prepareChat(chat('mera naam kya hai?'), OWNER as any);
    expect(systemOf(asked)).toContain("User's name is Asha.");
  });

  it('treats a greeting with a file as a normal message', async () => {
    const { service, attachments } = makeService();
    attachments.findOwned.mockResolvedValue(new Map([['f1', { id: 'f1', name: 'notes.txt', kind: 'document' }]]));
    attachments.buildModelInput.mockResolvedValue({ messages: [{ role: 'user', content: 'hi' }], routerMessages: [{ role: 'user', content: 'hi' }] });
    const prepared = await service.prepareChat({ messages: [{ role: 'user', content: 'hi', attachmentIds: ['f1'] }] } as any, OWNER as any);
    expect(systemOf(prepared).startsWith(CORE_SYSTEM_PROMPT)).toBe(true);
  });
});

describe('AiService attachments', () => {
  const FILE_ID = '0b6f6c1e-3c7a-4a52-9d0b-7a1c2e4f5a60';
  const withFile = (content = 'what is in this photo?') => ({
    messages: [{ role: 'user' as const, content, attachmentIds: [FILE_ID] }],
    conversationId: CONV_ID,
  });

  it('rejects files from guests', async () => {
    const { service, attachments } = makeService();
    await expect(service.prepareChat(withFile())).rejects.toBeInstanceOf(ForbiddenException);
    expect(attachments.findOwned).not.toHaveBeenCalled();
  });

  it('routes to a vision model, sends the image parts and links the file to the saved message', async () => {
    const prisma = makePrisma(OWNER.id);
    prisma.message.create.mockResolvedValue({ id: 'msg-1' });
    const { service, router, attachments } = makeService(prisma);
    attachments.findOwned.mockResolvedValue(new Map([[FILE_ID, { id: FILE_ID, name: 'cat.png', kind: 'image' }]]));
    const imageTurn = { role: 'user', content: [{ type: 'text', text: 'what is in this photo?' }, { type: 'image_url', image_url: { url: 'data:x' } }] };
    attachments.buildModelInput.mockResolvedValue({
      messages: [imageTurn],
      routerMessages: [{ role: 'user', content: 'what is in this photo?\n[image: cat.png]' }],
      requiresVision: true,
      extraInputTokens: 1000,
    });

    const prepared = await service.prepareChat(withFile(), OWNER as any);

    expect(attachments.findOwned).toHaveBeenCalledWith(OWNER.id, [FILE_ID]);
    expect((router.route.mock.calls[0] as any[])[0]).toMatchObject({ requiresVision: true, extraInputTokens: 1000 });
    expect(prepared.messages.at(-1)).toEqual({ role: 'user', content: [expect.objectContaining({ type: 'text' }), ...imageTurn.content] });
    expect(userTextOf(prepared)).toBe('what is in this photo?');
    expect(attachments.linkToMessage).toHaveBeenCalledWith(OWNER.id, [FILE_ID], 'msg-1');
  });

  it('accepts a message that is only a file, and titles the chat from the file name', async () => {
    const prisma = makePrisma(OWNER.id);
    const { service, attachments } = makeService(prisma);
    attachments.findOwned.mockResolvedValue(new Map([[FILE_ID, { id: FILE_ID, name: 'report.pdf', kind: 'pdf' }]]));
    attachments.buildModelInput.mockResolvedValue({ messages: [], routerMessages: [], requiresVision: false, extraInputTokens: 0 });
    const titleSpy = vi.spyOn(service, 'generateSmartTitle');
    const prepared = await service.prepareChat(withFile(''), OWNER as any);
    expect(prepared.userText).toContain('report.pdf');
    expect(titleSpy).toHaveBeenCalledWith(expect.stringContaining('report.pdf'), expect.any(String));
  });
});

describe('AiService.generateChat', () => {
  it('generates with the routed decision, once, and tracks the result', async () => {
    const { service, gateway, tracker } = makeService();
    gateway.complete.mockResolvedValue({
      content: 'Hi!',
      candidate: fakeDecision.selected,
      usage: { inputTokens: 10, outputTokens: 2 },
      latencyMs: 5,
      finishReason: 'stop',
      validation: 'passed',
      retryCount: 0,
      fallbackCount: 0,
      aborted: false,
    });
    const res = await service.generateChat({ prompt: 'hello' });
    expect(gateway.complete).toHaveBeenCalledTimes(1);
    expect(gateway.complete.mock.calls[0][0]).toMatchObject(fakeDecision);
    expect(res.reply).toBe('Hi!');
    expect(tracker.record.mock.calls[0][2].status).toBe('success');
  });

  it('searches the web for news, shows "searching", then the sources', async () => {
    const { service, gateway, quota } = makeService();
    gateway.stream.mockImplementation(async function* () {
      yield { type: 'sources', sources: [{ title: 'BBC', url: 'https://bbc.com/x' }] };
      yield { type: 'model', candidate: fakeDecision.selected };
      yield { type: 'delta', content: 'Here is the latest news from today, with all the details you need.' };
      yield { type: 'done', result: { content: '...', candidate: fakeDecision.selected, usage: {}, aborted: false } };
    });
    const prepared = await service.prepareChat({ prompt: 'aaj ki taaza khabar batao' });
    expect(prepared.decision.webSearch).toBe(true);
    expect(quota.consumeSearch).toHaveBeenCalledTimes(1);
    // The web plugin may search for the latest message's text: the notes stay in the instructions
    expect(systemOf(prepared)).toContain('use the web search results');
    expect(prepared.messages.at(-1)).toEqual({ role: 'user', content: 'aaj ki taaza khabar batao' });
    const events: any[] = [];
    for await (const ev of service.streamChat(prepared)) events.push(ev);
    expect(events[0]).toEqual({ type: 'status', status: 'searching' });
    expect(events.find((e) => e.type === 'sources')?.sources).toEqual([{ title: 'BBC', url: 'https://bbc.com/x' }]);
  });

  // Dec 2026: only typing dots for 10-30 seconds looked stuck; Leo now says what it is doing
  it('says what it is working on, and that it is still working after a fallback', async () => {
    const { service, gateway } = makeService(undefined, async () => ({
      ...fakeDecision,
      classification: { taskType: 'coding', complexity: 'low' },
      showThinking: false,
    }));
    gateway.stream.mockImplementation(async function* () {
      yield { type: 'model', candidate: fakeDecision.selected };
      yield { type: 'model', candidate: fakeDecision.selected };
      yield { type: 'delta', content: 'Here is the page.' };
      yield { type: 'done', result: { content: 'Here is the page.', candidate: fakeDecision.selected, usage: {}, aborted: false } };
    });
    const prepared = await service.prepareChat({ prompt: 'php ka page bana do' });
    const events: any[] = [];
    for await (const ev of service.streamChat(prepared)) events.push(ev);
    const statuses = events.filter((e) => e.type === 'status');
    expect(statuses[0]).toEqual({ type: 'status', status: 'working', label: 'Writing the code' });
    expect(statuses[1]).toEqual({ type: 'status', status: 'working', label: 'Still working on it' });
    expect(statuses).toHaveLength(2);
  });

  it('answers without searching once the daily searches are used up', async () => {
    const { service, quota } = makeService();
    quota.canSearch.mockResolvedValue(false);
    const prepared = await service.prepareChat({ prompt: 'gold price today' });
    expect(prepared.decision.webSearch).toBeFalsy();
    expect(prepared.decision.notice).toMatch(/live web searches are used up/);
    expect(quota.consumeSearch).not.toHaveBeenCalled();
  });

  // Dec 2026: Claude Sonnet wrote search answers at ~10x Claude Haiku's cost, where the results carry the answer
  it('a search answer goes to the model best at research, but a premium one only for complex questions', async () => {
    const { service, router } = makeService();
    const candidate = (id: string, tier: string, research: number, cost: number) => ({ model: { id, tier, quality: { research } }, estimatedCostUsd: cost });
    const sonnet = candidate('anthropic/claude-sonnet-5.5', 'premium', 10, 0.01);
    const haiku = candidate('anthropic/claude-haiku-5.5', 'standard', 9, 0.001);
    const oss = candidate('openai/gpt-oss-120b', 'economy', 7, 0.0002);
    const decide = (complexity: string) =>
      router.route.mockResolvedValueOnce({ ...fakeDecision, classification: { taskType: 'research', complexity }, selected: oss, fallbacks: [haiku, sonnet] });

    decide('medium');
    const medium = await service.prepareChat({ prompt: 'aaj ki taaza khabar batao' });
    expect(medium.decision.webSearch).toBe(true);
    expect(medium.decision.selected).toBe(haiku);
    expect(medium.decision.fallbacks).toEqual([oss, sonnet]);

    decide('high');
    expect((await service.prepareChat({ prompt: 'aaj ki taaza khabar batao' })).decision.selected).toBe(sonnet);
  });

  it('ordinary questions: no forced search, the model gets the search tool and decides itself', async () => {
    const { service, quota } = makeService();
    const prepared = await service.prepareChat({ prompt: 'Explain photosynthesis simply' });
    expect(prepared.decision.webSearch).toBeFalsy();
    expect(prepared.decision.webSearchOnDemand).toBe(true);
    expect(noteOf(prepared)).toContain('You have a web search tool for this message');
    // Nothing is counted up front
    expect(quota.consumeSearch).not.toHaveBeenCalled();
  });

  it('counts a search only when the model actually ran one', async () => {
    const { service, gateway, quota } = makeService();
    const answer = (webSearches?: number) => ({
      content: 'Answer', candidate: fakeDecision.selected, usage: { inputTokens: 10, outputTokens: 2, webSearches },
      latencyMs: 5, finishReason: 'stop', validation: 'passed', retryCount: 0, fallbackCount: 0, aborted: false,
    });
    gateway.complete.mockResolvedValueOnce(answer(undefined));
    await service.generateChat({ prompt: 'Explain photosynthesis simply' });
    expect(quota.consumeSearch).not.toHaveBeenCalled();

    gateway.complete.mockResolvedValueOnce(answer(1));
    await service.generateChat({ prompt: 'koi recent php issue jo sabko affect kare?' });
    expect(quota.consumeSearch).toHaveBeenCalledTimes(1);
  });

  it('with today’s searches used up: no tool, and the model answers from what it knows instead of refusing', async () => {
    const { service, quota } = makeService();
    quota.canSearch.mockResolvedValue(false);
    const prepared = await service.prepareChat({ prompt: 'Explain photosynthesis simply' });
    expect(prepared.decision.webSearchOnDemand).toBeFalsy();
    expect(noteOf(prepared)).toContain("Live web search isn't available");
  });

  it('answers questions about itself with the fixed reply, without calling any model', async () => {
    const { service, gateway } = makeService();
    const prepared = await service.prepareChat({ prompt: 'tum kaunse model par chal rahe ho?' });
    const events = [];
    for await (const ev of service.streamChat(prepared)) events.push(ev);
    expect(gateway.stream).not.toHaveBeenCalled();
    expect(events.map((e: any) => e.content ?? '').join('')).toMatch(/^Main Leo hoon, Ask Leo par aapka apna AI saathi/);

    const res = await service.generateChat({ prompt: 'Which model are you?' });
    expect(gateway.complete).not.toHaveBeenCalled();
    expect(res.reply).toMatch(/^I'm Leo, your personal AI assistant on Ask Leo/);
  });

  it('cuts the answer and stops the model as soon as it starts naming itself', async () => {
    const { service, gateway } = makeService();
    let stoppedBy: AbortSignal | undefined;
    gateway.stream.mockImplementation(async function* (_d: unknown, _m: unknown, opts: { signal: AbortSignal }) {
      stoppedBy = opts.signal;
      yield { type: 'model', candidate: fakeDecision.selected };
      for (const c of ['Sure, happy to help with that. ', 'By the way, ', "I'm Chat", 'GPT from Open', 'AI and ', 'I was trained in 2023.']) {
        yield { type: 'delta', content: c };
      }
      yield { type: 'done', result: { content: '...', candidate: fakeDecision.selected, usage: {}, aborted: !!opts.signal.aborted } };
    });
    const prepared = await service.prepareChat({ prompt: 'help me write a poem' });
    let shown = '';
    for await (const ev of service.streamChat(prepared)) if (ev.type === 'chunk') shown += ev.content;
    expect(shown).not.toMatch(/chat\s?gpt|openai/i);
    expect(shown).toMatch(/^Sure, happy to help with that\. By the way, \n\nI'm Leo/);
    expect(stoppedBy?.aborted).toBe(true);
  });

  it('never tells the client which model answered', async () => {
    const { service, gateway } = makeService();
    gateway.complete.mockResolvedValue({
      content: 'Hi!', candidate: fakeDecision.selected, usage: {}, latencyMs: 5, finishReason: 'stop',
      validation: 'passed', retryCount: 0, fallbackCount: 0, aborted: false,
    });
    expect(JSON.stringify(await service.generateChat({ prompt: 'hello' }))).not.toMatch(/gpt-oss|GPT-OSS/);

    async function* fakeStream() {
      yield { type: 'model', candidate: fakeDecision.selected };
      yield { type: 'delta', content: 'Hi' };
      yield { type: 'done', result: { content: 'Hi', candidate: fakeDecision.selected, usage: {}, aborted: false } };
    }
    gateway.stream.mockImplementation(fakeStream);
    const prepared = await service.prepareChat({ prompt: 'hello' });
    const events = [];
    for await (const ev of service.streamChat(prepared)) events.push(ev);
    expect(events.find((e: any) => e.type === 'meta')).toEqual({ type: 'meta', attempt: 1, notice: undefined });
    expect(JSON.stringify(events)).not.toMatch(/gpt-oss|GPT-OSS/);
  });
});

describe('unlimited accounts', () => {
  const env = process.env.QUOTA_UNLIMITED_EMAILS;
  afterEach(() => {
    process.env.QUOTA_UNLIMITED_EMAILS = env;
  });
  it('an email on QUOTA_UNLIMITED_EMAILS gets Pro whatever its plan (any letter case); others keep theirs', () => {
    process.env.QUOTA_UNLIMITED_EMAILS = 'a@x.com, Krishna@Example.com';
    expect(userTierOf({ plan: 'free', email: 'krishna@example.com' })).toBe('pro');
    expect(userTierOf({ plan: 'free', email: 'other@example.com' })).toBe('free');
    process.env.QUOTA_UNLIMITED_EMAILS = '';
    expect(userTierOf({ plan: 'free', email: 'krishna@example.com' })).toBe('free');
  });
});

describe('userTierOf', () => {
  it('maps guests, free and pro users', () => {
    expect(userTierOf(undefined)).toBe('guest');
    expect(userTierOf({ plan: 'free' })).toBe('free');
    expect(userTierOf({ plan: 'pro' })).toBe('pro');
  });
});

describe('AiService quotas and regenerate', () => {
  it('stops before routing when the daily quota is used up, and stores nothing', async () => {
    const prisma = makePrisma();
    const { service, router, quota } = makeService(prisma);
    quota.check.mockRejectedValueOnce(new HttpException({ code: 'quota_exceeded' }, 429));
    await expect(service.prepareChat({ prompt: 'hi', conversationId: CONV_ID }, OWNER as any)).rejects.toBeInstanceOf(HttpException);
    expect(router.route).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(quota.consume).not.toHaveBeenCalled();
  });

  it('counts a message once the request is routed (guests by IP)', async () => {
    const { service, quota } = makeService();
    await service.prepareChat({ prompt: 'hi' }, undefined, '198.51.100.4');
    expect(quota.check).toHaveBeenCalledWith({ tier: 'guest', userId: undefined, ip: '198.51.100.4', unlimited: false });
    expect(quota.consume).toHaveBeenCalledTimes(1);
  });

  it('regenerate replaces the last answer instead of storing the question again', async () => {
    const prisma: any = makePrisma(OWNER.id, 'Existing title');
    prisma.message.findMany = vi.fn().mockResolvedValue([
      { id: 'a1', role: 'assistant', content: 'old answer' },
      { id: 'q1', role: 'user', content: 'same question' },
    ]);
    prisma.message.delete = vi.fn().mockResolvedValue({});
    const { service } = makeService(prisma);
    await service.prepareChat({ prompt: 'same question', conversationId: CONV_ID, regenerate: true }, OWNER as any);
    expect(prisma.message.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('treats a lapsed Pro plan as free', () => {
    expect(userTierOf({ plan: 'pro', planExpiresAt: new Date('2020-01-01') })).toBe('free');
    expect(userTierOf({ plan: 'pro', planExpiresAt: new Date(Date.now() + 86_400_000) })).toBe('pro');
  });
});

describe('AiService image creation', () => {
  const ask = (content: string, extra: Record<string, unknown> = {}) => ({ conversationId: CONV_ID, messages: [{ role: 'user' as const, content }], ...extra });
  const collect = async (gen: AsyncGenerator<any>) => {
    const events: any[] = [];
    for await (const e of gen) events.push(e);
    return events;
  };

  it('"create an image of…" creates a picture, saves it with Leo’s reply and counts it', async () => {
    const prisma = makePrisma(OWNER.id);
    prisma.message.create.mockResolvedValue({ id: 'msg-1' });
    const { service, images, attachments, quota, tracker, router } = makeService(prisma);

    const prepared = await service.prepare(ask('create an image of a red panda reading a book'), OWNER as any);
    expect('image' in prepared).toBe(true);
    expect(router.route).not.toHaveBeenCalled();

    const events = await collect(service.streamImage(prepared as any));
    expect(events[0]).toEqual({ type: 'status', status: 'generating_image' });
    expect(events.find((e) => e.type === 'images').images[0].id).toBe('img-1');
    expect(events.find((e) => e.type === 'chunk').content).toBe("Here's your image!");
    expect(images.generate).toHaveBeenCalledWith(expect.objectContaining({ style: 'photo' }), 'free', [], undefined);
    expect(quota.reserveMedia).toHaveBeenCalledWith(expect.anything(), 'image');
    expect(quota.releaseMedia).not.toHaveBeenCalled();
    expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'success', finalModel: 'google/gemini-nano-banana-2.1', costUsd: 0.039 });
    // The user message, then Leo's reply with the picture linked to it
    expect(prisma.message.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ role: 'assistant', content: "Here's your image!" }) });
    expect(attachments.linkToMessage).toHaveBeenLastCalledWith(OWNER.id, ['img-1'], 'msg-1');
    // Saved under the id the page is told about (so it can be rated)
    expect((prepared as any).replyId).toEqual(expect.any(String));
    expect(prisma.message.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ id: (prepared as any).replyId }) });
  });

  // A picture asked for with "image testing" was still drawn, saved and shown after the user had
  // sent the next message (which stops it): a stopped picture is now dropped
  describe('a stopped picture is not drawn, saved, shown or counted', () => {
    const PICTURE = { data: Buffer.from('pic'), mediaType: 'image/png', model: { id: 'm1', name: 'M1' }, costUsd: 0.04, latencyMs: 1, fallbackCount: 0 };
    async function run(stop: (made: ReturnType<typeof makeService>, controller: AbortController) => void) {
      const prisma = makePrisma(OWNER.id);
      prisma.message.create.mockResolvedValue({ id: 'msg-1' });
      const made = makeService(prisma);
      const prepared = await made.service.prepare(ask('create an image of a cat'), OWNER as any);
      const controller = new AbortController();
      stop(made, controller);
      const events = await collect(made.service.streamImage(prepared as any, controller.signal));
      const savedReply = prisma.message.create.mock.calls.some(([arg]: any[]) => arg.data.role === 'assistant');
      return { ...made, events, savedReply };
    }
    const expectDropped = ({ events, savedReply, attachments, quota }: Awaited<ReturnType<typeof run>>) => {
      expect(events.some((e) => e.type === 'images' || e.type === 'chunk')).toBe(false);
      expect(savedReply).toBe(false);
      expect(attachments.createGenerated).not.toHaveBeenCalled();
      expect(quota.releaseMedia).toHaveBeenCalled();
    };

    it('stopped while it is planned: nothing is drawn', async () => {
      const result = await run((_, c) => c.abort());
      expectDropped(result);
      expect(result.images.generate).not.toHaveBeenCalled();
      expect(result.tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'aborted', reason: 'stopped by the user before drawing' });
    });

    it('stopped while it is drawn: the finished picture is dropped, its cost still logged', async () => {
      const result = await run((made, c) =>
        made.images.generate.mockImplementationOnce(async () => {
          c.abort();
          return PICTURE;
        }),
      );
      expectDropped(result);
      expect(result.tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'aborted', reason: 'stopped by the user while drawing', costUsd: 0.04 });
    });

    it('the image model call cut off by the stop is not reported as a failed picture', async () => {
      const result = await run((made, c) =>
        made.images.generate.mockImplementationOnce(async () => {
          c.abort();
          throw new Error('This operation was aborted');
        }),
      );
      expectDropped(result);
      expect(result.tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'aborted' });
    });
  });

  it('a new message in a chat stops the stream still answering its previous one', () => {
    const { service } = makeService(makePrisma(OWNER.id));
    const first = new AbortController();
    const second = new AbortController();
    const releaseFirst = service.claimChat(CONV_ID, first);
    const releaseSecond = service.claimChat(CONV_ID, second);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    // The first one finishing does not let go of the chat the second one now holds
    releaseFirst();
    const third = new AbortController();
    service.claimChat(CONV_ID, third);
    expect(second.signal.aborted).toBe(true);
    // Nor does the second one finishing let go of the third's
    releaseSecond();
    service.claimChat(CONV_ID, new AbortController());
    expect(third.signal.aborted).toBe(true);
    // Another chat, or none (a guest), is not affected
    const other = new AbortController();
    service.claimChat('other-chat', other);
    service.claimChat(undefined, new AbortController());
    expect(other.signal.aborted).toBe(false);
  });

  // "correct this and give image" went straight to the image model, which only tidied the user's own
  // mistakes: Leo now works out the answer first, then draws it in the same reply (15 Dec 2026)
  describe('a picture of a solution: answer first, then the picture drawn from it', () => {
    const PHOTO_ID = '0b6f6c1e-3c7a-4a52-9d0b-7a1c2e4f5a61';
    const ANSWER = 'Move the lamp to the left table and turn the chair to face the window.';
    async function run(opts: { note?: string; failImage?: boolean } = {}) {
      const prisma = makePrisma(OWNER.id);
      const made = makeService(prisma);
      const { service, attachments, images, gateway } = made;
      attachments.findOwned.mockResolvedValue(new Map([[PHOTO_ID, { id: PHOTO_ID, kind: 'image', name: 'room.jpg', storagePath: `${OWNER.id}/room.jpg` }]]));
      attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,ROOM']);
      images.intent.mockResolvedValue('edit');
      images.solveFirst.mockResolvedValue(true);
      if (opts.note) {
        (service as any).imageCheck = {
          unavailable: () => undefined,
          check: vi.fn().mockResolvedValue({ evaluated: true, passed: false, problems: [{ issue: 'chair still faces the wall', severity: 'critical' }], note: opts.note, latencyMs: 1 }),
        };
      }
      if (opts.failImage) images.generate.mockRejectedValueOnce(new Error('provider down'));
      gateway.stream.mockImplementation(async function* () {
        yield { type: 'model', candidate: fakeDecision.selected };
        yield { type: 'delta', content: ANSWER };
        yield { type: 'done', result: { content: ANSWER, candidate: fakeDecision.selected, usage: {}, aborted: false } };
      });
      const prepared: any = await service.prepare(
        { conversationId: CONV_ID, messages: [{ role: 'user', content: 'correct this layout and give image', attachmentIds: [PHOTO_ID] }] },
        OWNER as any,
      );
      const events: any[] = [];
      if (!('image' in prepared) && !('video' in prepared)) for await (const ev of service.streamChat(prepared)) events.push(ev);
      const text = events.filter((e) => e.type === 'chunk').map((e) => e.content).join('');
      return { ...made, prisma, prepared, events, text };
    }

    it('answers in text first (told the picture follows), then draws that answer from the user\'s photo, in the same reply', async () => {
      const { prepared, events, text, images, attachments, prisma, quota } = await run();
      expect('image' in prepared).toBe(false);
      expect(JSON.stringify(prepared.messages)).toContain('the app itself makes the picture from it');
      expect(text).toBe(ANSWER);
      // The picture is planned from the user's photo, with the answer as Leo's latest reply
      const [userText, refs, , , , context] = images.plan.mock.calls[0];
      expect(userText).toBe('correct this layout and give image');
      expect(refs).toBe(1);
      expect(context).toContain(`Leo: ${ANSWER}`);
      expect(events.find((e) => e.type === 'images').images[0].id).toBe('img-1');
      // Saved: the answer, with the picture linked to it (no second message, no "Here's your image!")
      expect(attachments.linkToMessage).toHaveBeenCalledWith(OWNER.id, ['img-1'], prepared.replyId);
      expect(prisma.message.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ id: prepared.replyId, role: 'assistant', content: ANSWER }) });
      expect(quota.reserveMedia).toHaveBeenCalledWith(expect.anything(), 'image');
    });

    it('a picture that is still wrong after its check adds that line under the answer', async () => {
      const { text, prisma, prepared } = await run({ note: 'The chair still faces the wall.' });
      expect(text).toBe(`${ANSWER}\n\nThe chair still faces the wall.`);
      expect(prisma.message.update).toHaveBeenCalledWith({ where: { id: prepared.replyId }, data: { content: `${ANSWER}\n\nThe chair still faces the wall.` } });
    });

    it('a failed picture keeps the answer, says the picture failed and gives back the image allowance', async () => {
      const { text, quota } = await run({ failImage: true });
      expect(text.startsWith(`${ANSWER}\n\n`)).toBe(true);
      expect(text.length).toBeGreaterThan(ANSWER.length + 10);
      expect(quota.releaseMedia).toHaveBeenCalledWith('image:key');
    });

    it('without "solve first" the picture is made directly, as before', async () => {
      const { service, images, attachments } = makeService();
      attachments.findOwned.mockResolvedValue(new Map([[PHOTO_ID, { id: PHOTO_ID, kind: 'image', name: 'room.jpg' }]]));
      images.intent.mockResolvedValue('edit');
      const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'make it darker', attachmentIds: [PHOTO_ID] }] }, OWNER as any);
      expect('image' in prepared).toBe(true);
    });
  });

  describe('each picture is checked before it is shown', () => {
    const FIRST = { data: Buffer.from('first'), mediaType: 'image/png', model: { id: 'm1', name: 'M1' }, costUsd: 0.04, latencyMs: 1, fallbackCount: 0 };
    const SECOND = { ...FIRST, data: Buffer.from('second'), costUsd: 0.05 };
    const ok = { evaluated: true, passed: true, problems: [], costUsd: 0.03, latencyMs: 1 };
    const wrong = (note: string, fixPrompt = 'a cat with exactly one tail') => ({
      evaluated: true,
      passed: false,
      problems: [{ issue: 'two tails', severity: 'critical' }],
      fixPrompt,
      note,
      costUsd: 0.03,
      latencyMs: 1,
    });
    async function run(...reports: any[]) {
      const prisma = makePrisma(OWNER.id);
      prisma.message.create.mockResolvedValue({ id: 'msg-1' });
      const made = makeService(prisma);
      const check = vi.fn();
      for (const r of reports) check.mockResolvedValueOnce(r);
      (made.service as any).imageCheck = { unavailable: () => undefined, check };
      made.images.generate.mockResolvedValueOnce(FIRST).mockResolvedValueOnce(SECOND);
      const prepared = await made.service.prepare(ask('create an image of a cat'), OWNER as any);
      const events = await collect(made.service.streamImage(prepared as any));
      return { ...made, check, events, reply: events.find((e) => e.type === 'chunk').content };
    }

    it('a right picture is shown as made, once checked', async () => {
      const { images, check, events, reply, attachments, tracker } = await run(ok);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0][0]).toBe(FIRST);
      expect(check.mock.calls[0][1]).toMatchObject({ userText: 'create an image of a cat', prompt: 'a cat', originals: [] });
      expect(images.generate).toHaveBeenCalledTimes(1);
      expect(events.some((e) => e.label === 'Checking the picture…')).toBe(true);
      expect(reply).toBe("Here's your image!");
      expect(attachments.createGenerated.mock.calls[0][1]).toBe(FIRST.data);
      // Picture plus check in the cost log
      expect(tracker.recordImage.mock.calls[0][1].costUsd).toBeCloseTo(0.07, 6);
      expect(tracker.recordImage.mock.calls[0][1].reason).toContain('check passed');
    });

    it('a wrong picture is made again from the corrected instruction; the fixed one is shown', async () => {
      const { images, events, reply, attachments } = await run(wrong('Still two tails.'), ok);
      expect(images.generate).toHaveBeenCalledTimes(2);
      expect(images.generate.mock.calls[1][0]).toMatchObject({ prompt: 'a cat with exactly one tail' });
      expect(events.some((e) => e.label === 'Fixing the picture…')).toBe(true);
      expect(attachments.createGenerated.mock.calls[0][1]).toBe(SECOND.data);
      // The corrected instruction is what the picture is saved with (follow-ups build on it)
      expect(attachments.createGenerated.mock.calls[0][4]).toBe('a cat with exactly one tail');
      expect(reply).toBe("Here's your image!");
    });

    it('still wrong after the retry: the reply says what is off instead of claiming it is done', async () => {
      const { reply, tracker } = await run(wrong('The cat still has two tails.'), wrong('The cat still has two tails.'));
      expect(reply).toBe('The cat still has two tails.');
      expect(tracker.recordImage.mock.calls[0][1].reason).toContain('still failing: two tails');
    });

    it('an unchecked picture (the checker failed) is shown as made', async () => {
      const { images, reply } = await run({ evaluated: false, skipped: 'check failed: timeout', passed: true, problems: [], latencyMs: 1 });
      expect(images.generate).toHaveBeenCalledTimes(1);
      expect(reply).toBe("Here's your image!");
    });
  });

  it('the "Create image" mode creates a picture whatever the wording', async () => {
    const { service } = makeService();
    expect('image' in (await service.prepare(ask('sunset over Goa beach', { mode: 'image' }), OWNER as any))).toBe(true);
  });

  it('ordinary questions still get a text answer', async () => {
    const { service } = makeService();
    const prepared = await service.prepare(ask('what is a mutual fund?'), OWNER as any);
    expect('decision' in prepared).toBe(true);
  });

  it('guests are asked to log in, before anything is stored', async () => {
    const prisma = makePrisma();
    const { service, quota } = makeService(prisma);
    quota.reserveMedia.mockRejectedValue(new HttpException('Log in to create images with Leo.', 429));
    await expect(service.prepare(ask('make an image of a cat'))).rejects.toBeInstanceOf(HttpException);
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('an attached photo + "remove the background" edits that photo', async () => {
    const { service, attachments, images } = makeService();
    const FILE = '0b6f6c1e-3c7a-4a52-9d0b-7a1c2e4f5a60';
    attachments.findOwned.mockResolvedValue(new Map([[FILE, { id: FILE, kind: 'image', name: 'me.jpg' }]]));
    attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,AAA']);
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'remove the background', attachmentIds: [FILE] }] }, OWNER as any);
    await collect(service.streamImage(prepared as any));
    // The planner also sees the photo itself, so its prompt matches what is in it
    // (no earlier message: nothing for a short follow-up to continue)
    expect(images.plan).toHaveBeenCalledWith('remove the background', 1, expect.any(String), 'free', undefined, '', ['data:image/jpeg;base64,AAA'], undefined, false);
    expect(images.generate.mock.calls[0][2]).toEqual(['data:image/jpeg;base64,AAA']);
  });

  it('"make it darker" right after Leo made a picture changes that picture', async () => {
    const { service, attachments } = makeService();
    attachments.latestGeneratedImages.mockResolvedValue([{ id: 'img-0', kind: 'image' }]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,BBB']);
    const prepared = await service.prepare(ask('make it darker'), OWNER as any);
    expect('image' in prepared).toBe(true);
    expect((prepared as any).image.references).toEqual(['data:image/png;base64,BBB']);
  });

  // A photo asking for a fix, Leo explains the fix in text, then "give edit image" drew an unrelated
  // picture, as only Leo's own pictures were looked at (15 Dec 2026)
  const FIX = `The layout needs one change. ${'The parts are in the wrong places. '.repeat(15)}The fix: move the lamp to the left table and turn the chair to face the window.`;
  const fixChat = (last: string) => ({
    conversationId: CONV_ID,
    messages: [
      { role: 'user' as const, content: 'correct this' },
      { role: 'assistant' as const, content: FIX },
      { role: 'user' as const, content: last },
    ],
  });
  const PHOTO = { id: 'photo', kind: 'image', mimeType: 'image/jpeg', userId: OWNER.id, extractedText: null, createdAt: new Date('2026-12-15T07:52:00Z') };

  it('"give edit image" after the user\'s photo and Leo\'s explanation changes that photo, with the whole fix', async () => {
    const { service, attachments, images } = makeService();
    attachments.latestUserImages.mockResolvedValue([PHOTO]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,PHOTO']);
    images.intent.mockResolvedValue('edit');
    const prepared: any = await service.prepare(fixChat('give edit image.'), OWNER as any);
    // The intent check is told there is a picture, so "edit" isn't turned into a new picture
    expect(images.intent.mock.calls[0][2]).toBe(true);
    expect(attachments.imageDataUrls).toHaveBeenCalledWith([PHOTO]);
    expect(prepared.image.references).toEqual(['data:image/jpeg;base64,PHOTO']);
    // The fix is past Leo's first 400 characters, and still reaches the planner
    expect(prepared.image.context).toContain('turn the chair to face the window');
  });

  it('the same without the intent model: the word rules also change the user\'s photo', async () => {
    const { service, attachments } = makeService();
    attachments.latestUserImages.mockResolvedValue([PHOTO]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,PHOTO']);
    const prepared: any = await service.prepare(fixChat('give edit image.'), OWNER as any);
    expect(prepared.image.references).toEqual(['data:image/jpeg;base64,PHOTO']);
  });

  it('after a screenshot, a follow-up not about a picture ("change it to Python") ignores the upload', async () => {
    const { service, attachments, images } = makeService();
    attachments.latestUserImages.mockResolvedValue([PHOTO]);
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare(fixChat('change it to Python'), OWNER as any);
    expect('image' in prepared).toBe(false);
    expect(images.intent).not.toHaveBeenCalled();
  });

  // Then a fix to Leo's edit ("keep only one lamp and give edit image again") changes Leo's edit:
  // the planner is told so, and writes only that change (15 Dec 2026)
  it('a fix to Leo\'s own edited picture changes that picture and tells the planner it is Leo\'s', async () => {
    const { service, attachments, images } = makeService();
    const EDITED = { id: 'edit-1', kind: 'image', mimeType: 'image/png', userId: OWNER.id, storagePath: `${OWNER.id}/generated/edit-1.png`, extractedText: 'Move the lamp to the left table.', createdAt: new Date('2026-12-15T08:42:17Z') };
    attachments.latestUserImages.mockResolvedValue([{ ...PHOTO, storagePath: `${OWNER.id}/photo.jpg` }]);
    attachments.latestGeneratedImages.mockResolvedValue([EDITED]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,EDITED']);
    images.intent.mockResolvedValue('edit');
    const prepared: any = await service.prepare(fixChat('you have drawn 2 lamps, keep only one and give edit image again.'), OWNER as any);
    expect(attachments.imageDataUrls).toHaveBeenCalledWith([EDITED]);
    expect(prepared.image.leoPicture).toBe(true);
    await collect(service.streamImage(prepared));
    expect(images.plan.mock.calls[0][8]).toBe(true);
  });

  it('isLeoPicture: only pictures Leo saved for this user count', () => {
    expect(isLeoPicture('u1', [{ storagePath: 'u1/generated/a.png' }])).toBe(true);
    expect(isLeoPicture('u1', [{ storagePath: 'u1/a.jpg' }])).toBe(false);
    expect(isLeoPicture('u1', [{ storagePath: 'u2/generated/a.png' }])).toBe(false);
    expect(isLeoPicture('u1', [{ storagePath: 'u1/generated/a.png' }, { storagePath: 'u1/b.jpg' }])).toBe(false);
    expect(isLeoPicture('u1', [])).toBe(false);
  });

  it('the user\'s newer upload wins over Leo\'s older picture, and Leo\'s newer picture over an older upload', async () => {
    const leo = [{ id: 'leo', createdAt: new Date('2026-12-15T08:00:00Z') }];
    const before = [{ id: 'mine', createdAt: new Date('2026-12-15T07:00:00Z') }];
    const after = [{ id: 'mine', createdAt: new Date('2026-12-15T09:00:00Z') }];
    expect(newestPictures(leo, before)).toBe(leo);
    expect(newestPictures(leo, after)).toBe(after);
    expect(newestPictures([], after)).toBe(after);
    expect(newestPictures(leo, [])).toBe(leo);
  });

  // The chat from the bug report: the rules don't know these words, the intent model does
  const bannerChat = (last: string) => ({
    conversationId: CONV_ID,
    messages: [
      { role: 'user' as const, content: 'create a modern design banner for my shop guchuu singh electronics' },
      { role: 'assistant' as const, content: "Here's your modern banner for Guchuu Singh Electronics!" },
      { role: 'user' as const, content: last },
    ],
  });

  it('"ek realistic sa bana ke do…" after a banner: the intent model says edit, and the banner is changed', async () => {
    const { service, attachments, images } = makeService();
    attachments.latestGeneratedImages.mockImplementation(async (_u: string, _c: string, lookback = 1) =>
      lookback > 1 ? [{ id: 'banner', kind: 'image', userId: OWNER.id }] : [],
    );
    attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,BANNER']);
    images.intent.mockResolvedValue('edit');
    const prepared = await service.prepare(bannerChat('suno ek kaaam kro , ek dm realistic sa bana ke do and usmein kuch products bhi show krwa do'), OWNER as any);
    expect('image' in prepared).toBe(true);
    expect((prepared as any).image.references).toEqual(['data:image/png;base64,BANNER']);
    expect(images.intent.mock.calls[0][2]).toBe(true);
  });

  it('"image generate krke do bhai": a new picture, planned with the chat so far', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('create');
    const prepared = await service.prepare(bannerChat('image generate krke do bhai'), OWNER as any);
    expect('image' in prepared).toBe(true);
    await collect(service.streamImage(prepared as any));
    expect(images.plan.mock.calls[0][5]).toContain('guchuu singh electronics');
  });

  it('right after Leo made a video, "camera angles aur zoom daalo" makes a new video, not a picture', async () => {
    const { service, attachments, images } = makeService();
    attachments.latestGeneratedVideo.mockResolvedValue({ id: 'vid-0', kind: 'video', mimeType: 'video/mp4', userId: OWNER.id, extractedText: 'A club party with dancers' });
    images.intent.mockResolvedValue('edit');
    const prepared = await service.prepare(bannerChat('alag alag camera angles, zoom-in zoom-out aur Bollywood gaana daalo'), OWNER as any);
    expect('video' in prepared).toBe(true);
    expect((prepared as any).video.context).toContain('A club party with dancers');
    expect(images.intent.mock.calls[0][4]).toBe(true);
  });

  describe('changing or continuing Leo\'s latest clip', () => {
    const CLIP = { id: 'vid-0', kind: 'video', mimeType: 'video/mp4', userId: OWNER.id, storagePath: 'u/generated/vid-0.mp4', extractedText: 'A man in a blue shirt walks', createdAt: new Date('2026-12-16T10:00:00Z') };
    const PREVIOUS = { url: 'https://files.test/vid-0.mp4', seconds: 4, hasAudio: true, aspectRatio: '16:9', lastFrame: 'data:image/jpeg;base64,LAST', shows: 'A man in a blue shirt walks' };
    const withClip = () => {
      const made = makeService();
      (made.prisma.message as any).update = vi.fn().mockResolvedValue({});
      made.attachments.latestGeneratedVideo.mockResolvedValue(CLIP);
      made.attachments.previousVideo.mockResolvedValue(PREVIOUS);
      made.images.intent.mockResolvedValue('edit');
      return made;
    };
    const planned = (over: object) => ({ aspectRatio: '16:9', seconds: 4, audio: true, prompt: 'Change the shirt to red.', reply: 'Ye raha!', blocked: false, method: 'llm', ...over });

    it('"shirt red kar do": the clip reaches the planner, and the saved prompt keeps what the clip shows', async () => {
      const { service, attachments, videos } = withClip();
      videos.plan.mockResolvedValue(planned({ previous: 'edit', sourceUrl: PREVIOUS.url }));
      const prepared = await service.prepare(bannerChat('shirt red kar do'), OWNER as any);
      const events = await collect(service.streamVideo(prepared as any));
      expect(attachments.previousVideo).toHaveBeenCalledWith(CLIP);
      expect(videos.plan.mock.calls[0][7]).toEqual(PREVIOUS);
      expect(videos.generate.mock.calls[0][0].previous).toBe('edit');
      expect(videos.generate.mock.calls[0][2]).toBeUndefined();
      expect(attachments.createGenerated.mock.calls[0][4]).toBe('A man in a blue shirt walks Changed afterwards: Change the shirt to red.');
      expect(events.some((e: any) => e.label === 'Editing your video…')).toBe(true);
    });

    it('"part 2": the new clip starts from the last frame of the one before', async () => {
      const { service, videos } = withClip();
      videos.plan.mockResolvedValue(planned({ previous: 'continue', prompt: 'The man sits down.' }));
      const prepared = await service.prepare(bannerChat('iska part 2 banao'), OWNER as any);
      await collect(service.streamVideo(prepared as any));
      expect(videos.generate.mock.calls[0][2]).toBe('data:image/jpeg;base64,LAST');
    });

    it('a logo, text or print put into the clip is a video change, even when the intent model reads a picture; "ek logo bana do" stays a picture', async () => {
      const { service, images } = withClip();
      images.intent.mockResolvedValue('create');
      const logo = await service.prepare(bannerChat('ab dono ki shirt mein top right corner mein T company logo ki tarah add krdo'), OWNER as any);
      expect((logo as any).video).toMatchObject({ previousVideo: PREVIOUS });
      const newLogo = await service.prepare(bannerChat('ek logo bana do mere cafe ke liye'), OWNER as any);
      expect('video' in newLogo).toBe(false);
    });

    it('"the video which u have created usmein …" means the clip even after a newer picture; a named photo still wins', async () => {
      const { service, attachments, images } = withClip();
      attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,PIC']);
      // Leo made a picture after the clip
      attachments.latestGeneratedImages.mockResolvedValue([{ id: 'p', kind: 'image', userId: OWNER.id, createdAt: new Date('2026-12-16T11:00:00Z') }]);
      images.intent.mockResolvedValue('edit');
      const named = await service.prepare(bannerChat('the video which u have created usmein dono character ke shirts mein t logo add krdo'), OWNER as any);
      expect((named as any).video).toMatchObject({ previousVideo: PREVIOUS, image: undefined });
      images.intent.mockResolvedValue('animate');
      const photo = await service.prepare(bannerChat('is photo ko video mein badlo'), OWNER as any);
      expect((photo as any).video).toMatchObject({ previousVideo: undefined, image: 'data:image/png;base64,PIC' });
    });

    it('"isko" in video mode means the clip, not an older picture; a newer picture or a GIF wins', async () => {
      const { service, attachments } = withClip();
      const ask = (mode: string) => service.prepare({ ...bannerChat('isko red karo'), mode } as any, OWNER as any);
      attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,PIC']);
      attachments.latestGeneratedImages.mockResolvedValue([{ id: 'p', kind: 'image', userId: OWNER.id, createdAt: new Date('2026-12-16T09:00:00Z') }]);
      expect(((await ask('video')) as any).video).toMatchObject({ previousVideo: PREVIOUS, image: undefined });
      expect(((await ask('gif')) as any).video).toMatchObject({ previousVideo: undefined, image: 'data:image/png;base64,PIC' });
      attachments.latestGeneratedImages.mockResolvedValue([{ id: 'p', kind: 'image', userId: OWNER.id, createdAt: new Date('2026-12-16T11:00:00Z') }]);
      expect(((await ask('video')) as any).video).toMatchObject({ previousVideo: undefined, image: 'data:image/png;base64,PIC' });
    });

    it('an unreadable clip falls back to a new one, and the intent model being down does not lose the edit', async () => {
      const { service, attachments, images } = withClip();
      images.intent.mockResolvedValue(null);
      expect(((await service.prepare(bannerChat('shirt ka colour red karo'), OWNER as any)) as any).video.previousVideo).toEqual(PREVIOUS);
      attachments.previousVideo.mockResolvedValue(undefined);
      expect(((await service.prepare(bannerChat('shirt ka colour red karo'), OWNER as any)) as any).video.previousVideo).toBeUndefined();
    });

    it('a clip that should have sound but has none says so and is not counted', async () => {
      const { service, videos, quota } = withClip();
      videos.generate.mockResolvedValue({ data: Buffer.from('v'), mediaType: 'video/mp4', model: { id: 'm', name: 'M' }, seconds: 4, latencyMs: 1, fallbackCount: 0, missingSound: true });
      videos.plan.mockResolvedValue(planned({}));
      const prepared = await service.prepare(bannerChat('ek aur video banao'), OWNER as any);
      const events = await collect(service.streamVideo(prepared as any));
      expect(events.find((e: any) => e.type === 'chunk')).toMatchObject({ content: expect.stringContaining('awaaz nahi aa paayi') });
      expect(quota.releaseMedia).toHaveBeenCalled();
    });

    describe('"redo" (a close-up, another angle, new words): the shot made again from the clip\'s first frame', () => {
      const STORED = { ...PREVIOUS, data: Buffer.from('clip') };
      const PROMPT = 'A man in a blue shirt walks; the camera moves in to a close-up of his face.';
      const redo = async (over: object = {}) => {
        const made = withClip();
        made.attachments.previousVideo.mockResolvedValue(STORED);
        made.videos.plan.mockResolvedValue(planned({ previous: 'redo', usePicture: true, prompt: PROMPT, ...over }));
        vi.mocked(firstFrame).mockClear();
        vi.mocked(withSoundOf).mockClear();
        const prepared = await made.service.prepare(bannerChat('shirt red kar do'), OWNER as any);
        return { ...made, prepared };
      };

      it('the new clip starts from the first frame only, keeps its own new sound, and is saved with its own description', async () => {
        const { service, videos, images, tracker, attachments, prepared } = await redo();
        const events = await collect(service.streamVideo(prepared as any));
        expect(firstFrame).toHaveBeenCalledWith(STORED.data);
        expect(videos.generate.mock.calls[0][2]).toBe('data:image/jpeg;base64,FIRST');
        expect(images.generate).not.toHaveBeenCalled();
        expect(withSoundOf).not.toHaveBeenCalled();
        expect(events.some((e: any) => e.label === 'Making your video again…')).toBe(true);
        expect(tracker.recordVideo.mock.calls[0][1].reason).toContain('made again from the first frame');
        expect(attachments.createGenerated.mock.calls[0][4]).toBe(PROMPT);
      });

      it('the first frame can\'t be read: the clip starts from its last frame instead', async () => {
        const { service, videos, prepared } = await redo();
        vi.mocked(firstFrame).mockRejectedValueOnce(new Error('ffmpeg failed'));
        await collect(service.streamVideo(prepared as any));
        expect(videos.generate.mock.calls[0][2]).toBe(STORED.lastFrame);
      });

      it('another angle: the first frame is redrawn from it first (Nano Banana), and the clip starts from that picture', async () => {
        const { service, videos, images, tracker, prepared } = await redo({ angleFrame: { instruction: 'Show this same scene from the front.' } });
        await collect(service.streamVideo(prepared as any));
        expect(images.generate.mock.calls[0][0]).toMatchObject({ style: 'edit', prompt: 'Show this same scene from the front.', modelId: IMAGE_MODELS_BY_STYLE.edit[0].id, aspectRatio: '16:9' });
        expect(images.generate.mock.calls[0][2]).toEqual(['data:image/jpeg;base64,FIRST']);
        expect(videos.generate.mock.calls[0][2]).toBe(`data:image/png;base64,${Buffer.from('x').toString('base64')}`);
        expect(tracker.recordImage.mock.calls[0][0].requestId).toMatch(/:angle-frame$/);
        expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'success' });
        expect(tracker.recordVideo.mock.calls[0][1].reason).toContain('made again from another angle');
      });

      it('the picture editor fails: the clip is still made, from the first frame as it is', async () => {
        const { service, videos, images, tracker, attachments, prepared } = await redo({ angleFrame: { instruction: 'Show this same scene from the front.' } });
        images.generate.mockRejectedValue(new Error('image model down'));
        await collect(service.streamVideo(prepared as any));
        expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'failed', errorKind: 'image_failed' });
        expect(videos.generate.mock.calls[0][2]).toBe('data:image/jpeg;base64,FIRST');
        expect(attachments.createGenerated).toHaveBeenCalled();
        expect(tracker.recordVideo.mock.calls[0][1].status).toBe('success');
      });
    });

    describe('a photo sent right after the clip: the face from it put into the clip', () => {
      const PHOTO = '0b6f6c1e-3c7a-4a52-9d0b-7a1c2e4f5a61';
      const STORED = { ...PREVIOUS, data: Buffer.from('clip') };
      const INSTRUCTION = 'Replace the face of the man in the first image with the face of the person in the second image.';
      const withPhoto = (content: string) => {
        const made = withClip();
        made.attachments.previousVideo.mockResolvedValue(STORED);
        made.attachments.findOwned.mockResolvedValue(new Map([[PHOTO, { id: PHOTO, kind: 'image', name: 'me.jpg' }]]));
        made.attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,FACE']);
        const ask = () => made.service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content, attachmentIds: [PHOTO] }] } as any, OWNER as any);
        return { ...made, ask };
      };

      it('"is face ko video wale aadmi ki jagah laga do": the clip goes to the planner with the photo, not dropped', async () => {
        const { service, attachments, videos, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        videos.plan.mockResolvedValue(planned({ prompt: 'A man in a blue shirt walks', faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        const prepared = await ask();
        expect('video' in prepared).toBe(true);
        expect(attachments.previousVideo).toHaveBeenCalledWith(CLIP);
        expect((prepared as any).video).toMatchObject({ image: 'data:image/jpeg;base64,FACE', previousVideo: STORED });
        await collect(service.streamVideo(prepared as any));
        expect(videos.plan.mock.calls[0][1]).toBe(true);
        expect(videos.plan.mock.calls[0][7]).toEqual(STORED);
      });

      // Each frame given to the picture editor comes back as its own picture
      const editedFrames = (images: { generate: ReturnType<typeof vi.fn> }, fails?: 'last') =>
        images.generate.mockImplementation(async (_plan: unknown, _tier: unknown, refs: string[]) => {
          const which = refs[0] === STORED.lastFrame ? 'last' : 'first';
          if (which === fails) throw new Error('image model down');
          return { data: Buffer.from(which), mediaType: 'image/png', model: { id: 'google/gemini-nano-banana-2.1', name: 'Nano Banana 2.1' }, costUsd: 0.039, latencyMs: 9000, fallbackCount: 0 };
        });
      const png = (text: string) => `data:image/png;base64,${Buffer.from(text).toString('base64')}`;
      const imageRow = (tracker: { recordImage: ReturnType<typeof vi.fn> }, suffix: RegExp) => tracker.recordImage.mock.calls.find((c: any[]) => suffix.test(c[0].requestId));

      it('the face goes into the clip’s first and last frames at once (Nano Banana); the new clip starts from the first and ends on the last', async () => {
        const { service, images, videos, tracker, attachments, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        videos.plan.mockResolvedValue(planned({ prompt: 'A man in a blue shirt walks', faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        editedFrames(images);
        const events = await collect(service.streamVideo((await ask()) as any));
        expect(firstFrame).toHaveBeenCalledWith(STORED.data);
        expect(images.generate).toHaveBeenCalledTimes(2);
        for (const call of images.generate.mock.calls) expect(call[0]).toMatchObject({ style: 'edit', prompt: INSTRUCTION, modelId: IMAGE_MODELS_BY_STYLE.edit[0].id, aspectRatio: '16:9' });
        expect(images.generate.mock.calls.map((c: any[]) => c[2])).toEqual(
          expect.arrayContaining([
            ['data:image/jpeg;base64,FIRST', 'data:image/jpeg;base64,FACE'],
            [STORED.lastFrame, 'data:image/jpeg;base64,FACE'],
          ]),
        );
        // Starts from the first frame with the face, ends on the last one with the face
        expect(videos.generate.mock.calls[0][2]).toBe(png('first'));
        expect(videos.generate.mock.calls[0][0].faceSwap).toEqual({ instruction: INSTRUCTION, lastFrame: png('last') });
        expect(imageRow(tracker, /:face-frame$/)![1]).toMatchObject({ status: 'success', costUsd: 0.039, reason: expect.stringContaining('first frame') });
        expect(imageRow(tracker, /:face-frame-last$/)![1]).toMatchObject({ status: 'success', costUsd: 0.039, reason: expect.stringContaining('last frame') });
        expect(tracker.recordVideo.mock.calls[0][1].reason).toContain('with the face from the photo in the first and last frames');
        expect(events.some((e: any) => e.label === 'Putting the face into your video…')).toBe(true);
        // A new clip of the scene, not a change of the old one: saved with its own description
        expect(attachments.createGenerated.mock.calls[0][4]).toBe('A man in a blue shirt walks');
      });

      it('the new clip keeps the old clip’s sound (ffmpeg), so the background does not change with the face', async () => {
        const { service, videos, tracker, attachments, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        videos.plan.mockResolvedValue(planned({ prompt: 'A man in a blue shirt walks', faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        vi.mocked(withSoundOf).mockClear();
        await collect(service.streamVideo((await ask()) as any));
        expect(withSoundOf).toHaveBeenCalledWith(Buffer.from('v'), STORED.data);
        expect(attachments.createGenerated.mock.calls[0][1]).toEqual(Buffer.from('v+old sound'));
        expect(tracker.recordVideo.mock.calls[0][1].reason).toContain('with the face from the photo in the first and last frames with the sound of the previous clip');
      });

      it('the old sound is not used for a silent clip, after a silent clip, or when ffmpeg fails (the new sound stays)', async () => {
        const run = async (over: { audio?: boolean; hasAudio?: boolean; fails?: boolean }) => {
          const made = withPhoto('is face ko video wale aadmi ki jagah laga do');
          made.attachments.previousVideo.mockResolvedValue({ ...STORED, hasAudio: over.hasAudio ?? true });
          made.videos.plan.mockResolvedValue(planned({ faceSwap: { instruction: INSTRUCTION }, usePicture: true, audio: over.audio ?? true }));
          vi.mocked(withSoundOf).mockClear();
          if (over.fails) vi.mocked(withSoundOf).mockRejectedValueOnce(new Error('ffmpeg failed'));
          await collect(made.service.streamVideo((await made.ask()) as any));
          return { saved: made.attachments.createGenerated.mock.calls[0][1], reason: made.tracker.recordVideo.mock.calls[0][1].reason as string, called: vi.mocked(withSoundOf).mock.calls.length };
        };
        expect(await run({ audio: false })).toMatchObject({ saved: Buffer.from('v'), called: 0 });
        expect(await run({ hasAudio: false })).toMatchObject({ saved: Buffer.from('v'), called: 0 });
        const failed = await run({ fails: true });
        expect(failed).toMatchObject({ saved: Buffer.from('v'), called: 1 });
        expect(failed.reason).not.toContain('sound of the previous clip');
      });

      it('the last frame can’t get the face: the clip is still made, from the first frame only (never the same frame twice)', async () => {
        const { service, images, videos, tracker, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        videos.plan.mockResolvedValue(planned({ prompt: 'A man in a blue shirt walks', faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        editedFrames(images, 'last');
        await collect(service.streamVideo((await ask()) as any));
        expect(videos.generate.mock.calls[0][2]).toBe(png('first'));
        expect(videos.generate.mock.calls[0][0].faceSwap).toEqual({ instruction: INSTRUCTION });
        expect(imageRow(tracker, /:face-frame-last$/)![1]).toMatchObject({ status: 'failed', errorKind: 'image_failed' });
        expect(tracker.recordVideo.mock.calls[0][1]).toMatchObject({ status: 'success', reason: expect.stringContaining('with the face from the photo in the first frame only') });
      });

      it('a clip whose last frame could not be read: one picture only, the clip starts from the first frame', async () => {
        const { service, images, videos, attachments, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        attachments.previousVideo.mockResolvedValue({ ...STORED, lastFrame: undefined });
        videos.plan.mockResolvedValue(planned({ prompt: 'A man in a blue shirt walks', faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        editedFrames(images);
        await collect(service.streamVideo((await ask()) as any));
        expect(images.generate).toHaveBeenCalledTimes(1);
        expect(videos.generate.mock.calls[0][0].faceSwap).toEqual({ instruction: INSTRUCTION });
      });

      it('the face can’t be put in: no clip is made, the allowance is given back and the user is told', async () => {
        const { service, images, videos, tracker, quota, ask } = withPhoto('is face ko video wale aadmi ki jagah laga do');
        videos.plan.mockResolvedValue(planned({ faceSwap: { instruction: INSTRUCTION }, usePicture: true }));
        images.generate.mockRejectedValue(new Error('image model down'));
        const events = await collect(service.streamVideo((await ask()) as any));
        expect(videos.generate).not.toHaveBeenCalled();
        expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'failed', errorKind: 'image_failed' });
        expect(tracker.recordVideo.mock.calls[0][1]).toMatchObject({ status: 'failed', reason: expect.stringContaining('face frame') });
        expect(quota.releaseMedia).toHaveBeenCalled();
        expect(events.some((e: any) => e.type === 'videos')).toBe(false);
      });

      it('the planner says it is a new video of the person: the photo starts it, nothing else changes', async () => {
        const { service, images, videos, ask } = withPhoto('is photo wale ka video banao');
        images.intent.mockResolvedValue('animate');
        videos.plan.mockResolvedValue(planned({ prompt: 'The person waves.' }));
        await collect(service.streamVideo((await ask()) as any));
        expect(images.generate).not.toHaveBeenCalled();
        expect(videos.generate.mock.calls[0][2]).toBe('data:image/jpeg;base64,FACE');
      });

      it('a photo with a picture change ("isko black and white karo") is still a picture edit', async () => {
        const { ask } = withPhoto('isko black and white karo');
        expect('image' in (await ask())).toBe(true);
      });
    });

    describe('a change made with ffmpeg on the clip (words, no sound, shorter, another shape)', () => {
      const STORED = { ...PREVIOUS, data: Buffer.from('clip') };
      const LOCAL = { kind: 'text', text: 'AK Khushboo', position: 'bottom' };
      const edited = { data: Buffer.from('edited'), mediaType: 'video/mp4', model: { id: 'local/ffmpeg', name: 'ffmpeg (no AI model)' }, seconds: 4, costUsd: 0, latencyMs: 300, fallbackCount: 0 };

      it('"AK Khushboo likh do": the file is changed, no video model is called, nothing paid', async () => {
        const { service, attachments, videos, tracker } = withClip();
        attachments.previousVideo.mockResolvedValue(STORED);
        (videos as any).editLocally = vi.fn().mockResolvedValue(edited);
        videos.plan.mockResolvedValue(planned({ localEdit: LOCAL, modelId: 'local/ffmpeg', prompt: 'Written on the clip (bottom): "AK Khushboo".' }));
        const events = await collect(service.streamVideo((await service.prepare(bannerChat('neeche AK Khushboo likh do'), OWNER as any)) as any));
        expect((videos as any).editLocally).toHaveBeenCalledWith(expect.objectContaining({ localEdit: LOCAL }), STORED.data);
        expect(videos.generate).not.toHaveBeenCalled();
        expect(tracker.recordVideo.mock.calls[0][1]).toMatchObject({ status: 'success', costUsd: 0, candidates: ['local/ffmpeg'], finalModel: 'local/ffmpeg', reason: expect.stringContaining('changed with ffmpeg') });
        expect(attachments.createGenerated.mock.calls[0][4]).toBe('A man in a blue shirt walks Changed afterwards: Written on the clip (bottom): "AK Khushboo".');
        expect(events.some((e: any) => e.label === 'Editing your video…')).toBe(true);
      });

      it('the clip’s file could not be read: nothing is made, the allowance is given back', async () => {
        const { service, videos, quota } = withClip();
        (videos as any).editLocally = vi.fn().mockResolvedValue(edited);
        videos.plan.mockResolvedValue(planned({ localEdit: LOCAL, modelId: 'local/ffmpeg' }));
        await collect(service.streamVideo((await service.prepare(bannerChat('neeche AK Khushboo likh do'), OWNER as any)) as any));
        expect((videos as any).editLocally).not.toHaveBeenCalled();
        expect(videos.generate).not.toHaveBeenCalled();
        expect(quota.releaseMedia).toHaveBeenCalled();
      });
    });
  });

  it('a pasted "… Diwali video banao" stays a video even if the intent model says picture', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('create');
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: '10 second ka cinematic Diwali video banao, diye aur fireworks' }] }, OWNER as any);
    expect('video' in prepared).toBe(true);
  });

  it('"… video banao, realistic dikhao" stays a video; "video thumbnail banao" stays a picture', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('create');
    const video = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'Diwali ka video banao, realistic dikhao' }] }, OWNER as any);
    expect('video' in video).toBe(true);
    const picture = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'mere video ka thumbnail banao' }] }, OWNER as any);
    expect('image' in picture).toBe(true);
  });

  it('the meaning of the message wins over the word rules: a question about making collages is a text answer', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'how do people create image collages for instagram' }] }, OWNER as any);
    expect('image' in prepared).toBe(false);
    expect(images.generate).not.toHaveBeenCalled();
  });

  it('"ek aur bana do" after a picture: a new picture that knows what the last one showed', async () => {
    const { service, images, attachments } = makeService();
    attachments.latestGeneratedImages.mockResolvedValue([{ id: 'img-1', kind: 'image', mimeType: 'image/png', userId: OWNER.id, extractedText: 'A golden retriever puppy in a field of sunflowers' }]);
    images.intent.mockResolvedValue('create');
    const prepared: any = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'ek aur bana do' }] }, OWNER as any);
    expect(prepared.image.context).toContain('golden retriever');
  });

  it('the intent model saying "none" gives a text answer', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare(ask('banner ke liye 5 tagline ideas do'), OWNER as any);
    expect('image' in prepared).toBe(false);
    expect(images.intent).toHaveBeenCalled();
  });

  it('a message with nothing about pictures, and no recent picture, skips the intent model', async () => {
    const { service, images } = makeService();
    const prepared = await service.prepare(ask('what is UPI?'), OWNER as any);
    expect('image' in prepared).toBe(false);
    expect(images.intent).not.toHaveBeenCalled();
  });

  it('a request the planner blocks gets a polite reply and no image model call', async () => {
    const { service, images, tracker, quota } = makeService();
    images.plan.mockResolvedValue({ style: 'photo', aspectRatio: '1:1', prompt: '', reply: "I can't create that image.", blocked: true, method: 'llm' });
    const prepared = await service.prepare(ask('make an image of …'), OWNER as any);
    const events = await collect(service.streamImage(prepared as any));
    expect(images.generate).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === 'chunk').content).toBe("I can't create that image.");
    expect(quota.releaseMedia).toHaveBeenCalledWith('image:key');
    expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'rejected' });
  });
});

describe('AiService video creation', () => {
  const ask = (content: string, extra: Record<string, unknown> = {}) => ({ conversationId: CONV_ID, messages: [{ role: 'user' as const, content }], ...extra });
  const collect = async (gen: AsyncGenerator<any>) => {
    const events: any[] = [];
    for await (const e of gen) events.push(e);
    return events;
  };
  const withPlaceholder = () => {
    const prisma = makePrisma() as any;
    prisma.message.create = vi.fn().mockResolvedValue({ id: 'reply-1' });
    prisma.message.update = vi.fn().mockResolvedValue({});
    return prisma;
  };

  it('"ek reel bana do…" makes a video: status, the clip, then the reply, and the placeholder becomes the reply', async () => {
    const prisma = withPlaceholder();
    const { service, quota, attachments, tracker } = makeService(prisma);
    attachments.createGenerated.mockResolvedValue({ id: 'vid-1', name: 'leo-video.mp4', kind: 'video', mimeType: 'video/mp4', size: 10 });
    const prepared = await service.prepare(ask('ek reel bana do jisme baarish mein chai ka cup ho'), OWNER as any);
    expect('video' in prepared).toBe(true);
    const events = await collect(service.streamVideo(prepared as any));
    expect(events[0]).toEqual({ type: 'status', status: 'generating_video', label: 'Creating your video…' });
    expect(events[1]).toMatchObject({ type: 'status', status: 'generating_video', label: 'Creating a 5-second wide video…' });
    expect(events.find((e) => e.type === 'videos').videos[0].id).toBe('vid-1');
    expect(events.find((e) => e.type === 'chunk').content).toBe("Here's your video!");
    expect(quota.reserveMedia).toHaveBeenCalledWith(expect.anything(), 'video');
    expect(quota.releaseMedia).not.toHaveBeenCalled();
    expect(prisma.message.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'reply-1' }, data: expect.objectContaining({ content: "Here's your video!" }) }));
    expect(attachments.linkToMessage).toHaveBeenCalledWith(OWNER.id, ['vid-1'], 'reply-1');
    expect(tracker.recordVideo.mock.calls[0][1]).toMatchObject({ status: 'success', costUsd: 0.15 });
    // Remembered for a restart, and marked done once delivered
    expect(prisma.videoJob.create).toHaveBeenCalledWith({ data: expect.objectContaining({ messageId: 'reply-1', userId: OWNER.id, conversationId: CONV_ID, gif: false }) });
    expect(prisma.videoJob.updateMany).toHaveBeenCalledWith({ where: { messageId: 'reply-1', status: 'running' }, data: { status: 'done' } });
  });

  it('the provider job id is saved as soon as the provider accepts it, so a restart can resume it', async () => {
    const prisma = withPlaceholder();
    const { service, attachments, videos } = makeService(prisma);
    attachments.createGenerated.mockResolvedValue({ id: 'vid-1', name: 'leo-video.mp4', kind: 'video', mimeType: 'video/mp4', size: 10 });
    const original = videos.generate.getMockImplementation();
    videos.generate.mockImplementationOnce(async (...args: any[]) => {
      args[4]?.({ id: 'job-42', modelId: 'google/veo-3.1-lite', seconds: 8 });
      return original!(...(args as []));
    });
    const prepared = await service.prepare(ask('ek reel bana do jisme baarish mein chai ka cup ho'), OWNER as any);
    await collect(service.streamVideo(prepared as any));
    expect(prisma.videoJob.updateMany).toHaveBeenCalledWith({
      where: { messageId: 'reply-1', status: 'running' },
      data: expect.objectContaining({ providerJobId: 'job-42', modelId: 'google/veo-3.1-lite', seconds: 8 }),
    });
  });

  it('a clip whose quality check still finds an important miss is not counted against the daily limit, and says so', async () => {
    const prisma = withPlaceholder();
    const { service, quota, attachments, videos } = makeService(prisma);
    attachments.createGenerated.mockResolvedValue({ id: 'vid-1', name: 'leo-video.mp4', kind: 'video', mimeType: 'video/mp4', size: 10 });
    videos.generate.mockResolvedValueOnce({
      data: Buffer.from('v'), mediaType: 'video/mp4', model: { id: 'google/veo-3.1-lite', name: 'Veo' }, seconds: 8, costUsd: 0.4, latencyMs: 1, fallbackCount: 0,
      retryCount: 1,
      quality: { evaluated: true, passed: false, score: 30, checks: [], retryable: [{ id: 'subject', label: 'Main subject', passed: false, severity: 'critical' }], latencyMs: 1 },
    } as any);
    const prepared = await service.prepare(ask('make a video of animals talking in the forest'), OWNER as any);
    const events = await collect(service.streamVideo(prepared as any));
    expect(quota.releaseMedia).toHaveBeenCalledOnce();
    expect(events.find((e) => e.type === 'chunk').content).toMatch(/wasn't counted against your daily limit/);
  });

  it('the "Create video" mode makes a video whatever the wording', async () => {
    const { service } = makeService();
    const prepared = await service.prepare(ask('sunset at Goa beach', { mode: 'video' }), OWNER as any);
    expect('video' in prepared).toBe(true);
  });

  it('a scene with a length in seconds but no word "video" is checked by the intent model and becomes a video', async () => {
    const { service, images } = makeService(withPlaceholder());
    images.intent.mockResolvedValueOnce('video');
    const text = 'two friends arguing about cricket at a tea stall, one says Virat is the best, other says Rohit, speak in English, 10 sec';
    const prepared = await service.prepare(ask(text), OWNER as any);
    expect(images.intent).toHaveBeenCalledOnce();
    expect('video' in prepared).toBe(true);
  });

  it('a plain question without a length or media words never asks the intent model', async () => {
    const { service, images } = makeService();
    await service.prepare(ask('who is the best batsman, Virat or Rohit?'), OWNER as any);
    expect(images.intent).not.toHaveBeenCalled();
  });

  it('"isko video bana do" right after Leo made a picture starts the clip from that picture', async () => {
    const { service, attachments, videos } = makeService(withPlaceholder());
    attachments.latestGeneratedImages.mockResolvedValue([{ id: 'img-0', kind: 'image', userId: OWNER.id }]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,PIC']);
    const prepared = await service.prepare(ask('isko video bana do'), OWNER as any);
    expect((prepared as any).video.image).toBe('data:image/png;base64,PIC');
    await collect(service.streamVideo(prepared as any));
    expect(videos.generate.mock.calls[0][2]).toBe('data:image/png;base64,PIC');
  });

  it('the reply says when the clip is shorter than asked and passes on the planner note', async () => {
    const prisma = withPlaceholder();
    const { service, attachments, videos } = makeService(prisma);
    attachments.createGenerated.mockResolvedValue({ id: 'vid-1', name: 'leo-video.mp4', kind: 'video', mimeType: 'video/mp4', size: 10 });
    videos.plan.mockResolvedValue({ aspectRatio: '16:9', seconds: 10, askedSeconds: 20, audio: false, prompt: 'club', reply: 'Ye raha aapka club video!', note: 'Asli gaana nahi laga sakte.', blocked: false, method: 'llm' });
    videos.generate.mockResolvedValue({ data: Buffer.from('v'), mediaType: 'video/mp4', model: { id: 'm', name: 'M' }, seconds: 10, latencyMs: 1, fallbackCount: 0 });
    const prepared = await service.prepare(ask('20 second ka club video banao Gafur songs ke saath'), { ...OWNER, plan: 'pro' } as any);
    const events = await collect(service.streamVideo(prepared as any));
    const reply = events.find((e) => e.type === 'chunk').content;
    expect(reply).toMatch(/^Ye raha aapka club video!/);
    expect(reply).toMatch(/20 second maange/);
    expect(reply).toMatch(/Asli gaana nahi/);
  });

  it('"video banao" the planner asks about: a question back, nothing made, allowance given back', async () => {
    const prisma = withPlaceholder();
    const { service, quota, videos } = makeService(prisma);
    videos.plan.mockResolvedValue({ aspectRatio: '16:9', seconds: 5, audio: false, prompt: '', reply: 'Video mein kya dikhana hai?', ask: true, blocked: false, method: 'rules' });
    const prepared = await service.prepare(ask('Video banao'), OWNER as any);
    const events = await collect(service.streamVideo(prepared as any));
    expect(events.find((e) => e.type === 'chunk').content).toBe('Video mein kya dikhana hai?');
    expect(videos.generate).not.toHaveBeenCalled();
    expect(quota.releaseMedia).toHaveBeenCalledWith('video:key');
  });

  it('a failed video gives the daily allowance back and says so', async () => {
    const prisma = withPlaceholder();
    const { service, quota, videos } = makeService(prisma);
    videos.generate.mockRejectedValue(new Error('provider down'));
    const prepared = await service.prepare(ask('make a video of a dog surfing'), OWNER as any);
    const events = await collect(service.streamVideo(prepared as any));
    expect(quota.releaseMedia).toHaveBeenCalledWith('video:key');
    expect(events.find((e) => e.type === 'chunk').content).toMatch(/couldn't be created/);
    expect(prisma.message.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'reply-1' } }));
  });

  // The Karwa Chauth chat from the bug report: a picture, then "gif image for this same", then "this is not gif"
  it('"now create gif image for this same." after a picture: a GIF made from THAT picture, shown as a picture', async () => {
    const prisma = withPlaceholder();
    const { service, attachments, videos, images, quota } = makeService(prisma);
    attachments.latestGeneratedImages.mockResolvedValue([
      { id: 'img-k', kind: 'image', mimeType: 'image/png', userId: OWNER.id, extractedText: 'A married Indian woman in a red saree looking at the full moon through a sieve on Karwa Chauth night' },
    ]);
    attachments.imageDataUrls.mockResolvedValue(['data:image/png;base64,KARWA']);
    attachments.createGenerated.mockResolvedValue({ id: 'gif-1', name: 'leo-gif.gif', kind: 'image', mimeType: 'image/gif', size: 6 });
    images.intent.mockResolvedValue('animate_gif');
    const history = [
      { role: 'user' as const, content: 'create a karvachoth image beatifull night mode.' },
      { role: 'assistant' as const, content: "Here's your Karva Chauth night image!" },
      { role: 'user' as const, content: 'now create gif image for this same.' },
    ];
    const prepared: any = await service.prepare({ conversationId: CONV_ID, messages: history }, OWNER as any);

    expect('video' in prepared).toBe(true);
    expect(prepared.video.options.gif).toBe(true);
    expect(prepared.video.image).toBe('data:image/png;base64,KARWA');
    // The planner knows what the picture shows, so the GIF keeps its subject
    expect(prepared.video.context).toContain('red saree');
    expect(images.intent.mock.calls[0][2]).toBe(true);

    const events = await collect(service.streamVideo(prepared));
    expect(events.find((e) => e.type === 'status' && e.label)?.label).toBe('Turning your picture into a GIF…');
    // A GIF is never called a video while it is made
    expect(events.filter((e) => e.type === 'status').every((e) => e.gif && e.label && !/video/i.test(e.label))).toBe(true);
    expect(videos.generate.mock.calls[0][2]).toBe('data:image/png;base64,KARWA');
    expect(gifMock.videoToGif).toHaveBeenCalled();
    expect(attachments.createGenerated.mock.calls[0][2]).toBe('image/gif');
    expect(events.find((e) => e.type === 'images').images[0].id).toBe('gif-1');
    expect(events.some((e) => e.type === 'videos')).toBe(false);
    expect(quota.reserveMedia).toHaveBeenCalledWith(expect.anything(), 'video');
    expect(images.generate).not.toHaveBeenCalled();
  });

  // Live bug: this made a 5-second "YES" video and used the day's allowance
  it('"can u generate gif tell me yes or no" is answered in text, even if the intent model says gif', async () => {
    const { service, images, videos } = makeService(withPlaceholder());
    images.intent.mockResolvedValue('gif');
    const prepared = await service.prepare(ask('can u generate gif tell me yes or no'), OWNER as any);
    expect('video' in prepared).toBe(false);
    expect(images.intent).not.toHaveBeenCalled();
    expect(videos.generate).not.toHaveBeenCalled();
  });

  it('"gif of a dancing cat": a GIF from the description', async () => {
    const { service, images } = makeService(withPlaceholder());
    images.intent.mockResolvedValue('gif');
    const prepared: any = await service.prepare(ask('make a gif of a dancing cat'), OWNER as any);
    expect(prepared.video.options.gif).toBe(true);
    expect(prepared.video.image).toBeUndefined();
  });

  it('when the intent model is unavailable, the word "gif" still makes a GIF (not a still picture)', async () => {
    const { service } = makeService(withPlaceholder());
    const prepared: any = await service.prepare(ask('this is not gif image give me animated image gif.'), OWNER as any);
    expect('video' in prepared).toBe(true);
    expect(prepared.video.options.gif).toBe(true);
  });

  it('the "Create GIF" mode makes a GIF whatever the wording', async () => {
    const { service } = makeService(withPlaceholder());
    const prepared: any = await service.prepare(ask('diwali diya with sparkles', { mode: 'gif' }), OWNER as any);
    expect(prepared.video.options.gif).toBe(true);
  });

  it('a GIF that cannot be converted is given as the video (already paid for), and says so', async () => {
    const { service, images, attachments } = makeService(withPlaceholder());
    images.intent.mockResolvedValue('gif');
    gifMock.videoToGif.mockRejectedValueOnce(new Error('ffmpeg is not available'));
    attachments.createGenerated.mockResolvedValue({ id: 'vid-9', kind: 'video', mimeType: 'video/mp4' });
    const prepared: any = await service.prepare(ask('make a gif of a dancing cat'), OWNER as any);
    const events = await collect(service.streamVideo(prepared));
    expect(attachments.createGenerated.mock.calls[0][2]).toBe('video/mp4');
    expect(events.find((e) => e.type === 'videos').videos[0].id).toBe('vid-9');
    expect(events.find((e) => e.type === 'chunk').content).toMatch(/couldn't be turned into a GIF/);
  });

  it('when the user leaves, the clip is still finished and saved to the chat', async () => {
    const prisma = withPlaceholder();
    const { service, videos, attachments } = makeService(prisma);
    let finish!: (v: unknown) => void;
    videos.generate.mockReturnValue(new Promise((r) => (finish = r)));
    attachments.createGenerated.mockResolvedValue({ id: 'vid-2', kind: 'video' });
    const prepared = await service.prepare(ask('make a video of a dog surfing'), OWNER as any);
    const controller = new AbortController();
    const gen = service.streamVideo(prepared as any, controller.signal);
    await gen.next(); // status
    await gen.next(); // status with the label
    controller.abort();
    const left = gen.next(); // the stream ends at the next heartbeat
    finish({ data: Buffer.from('v'), mediaType: 'video/mp4', model: { id: 'm', name: 'M' }, seconds: 5, latencyMs: 1, fallbackCount: 0 });
    expect((await left).done).toBe(true);
    await vi.waitFor(() => expect(attachments.linkToMessage).toHaveBeenCalledWith(OWNER.id, ['vid-2'], 'reply-1'));
  });

  it('asking whether Leo can make videos gets a text answer', async () => {
    const { service } = makeService();
    const prepared = await service.prepare(ask('can you make videos?'), OWNER as any);
    expect('video' in prepared).toBe(false);
  });
});

describe('AiService fallback chat titles', () => {
  it('names an image chat after its subject, not "Create an image of"', () => {
    const { service } = makeService();
    expect((service as any).heuristicTitle('create an image of a red panda reading a book')).toBe('A red panda reading');
    expect((service as any).heuristicTitle('Make me a picture of Goa beach at sunset')).toBe('Goa beach at sunset');
  });
});

describe('withPictureNote', () => {
  it('adds what Leo\'s latest picture shows to the chat context', () => {
    expect(withPictureNote('User: hi', [{ extractedText: 'A red  saree\non Karwa Chauth' }])).toBe("User: hi\n(Leo's latest picture in this chat shows: A red saree on Karwa Chauth)");
  });
  it('leaves the context alone when no prompt was kept (older pictures)', () => {
    expect(withPictureNote('User: hi', [{ extractedText: null }])).toBe('User: hi');
    expect(withPictureNote('', [])).toBe('');
  });
});

// Taken from a tester's real chats (Nov 2026): each case is a message that went wrong
describe('tester feedback regressions', () => {
  const ask = (content: string, extra: Record<string, unknown> = {}) => ({ conversationId: CONV_ID, messages: [{ role: 'user' as const, content }], ...extra });
  const LOGO = { id: 'img-9', kind: 'image', mimeType: 'image/png', userId: OWNER.id, extractedText: 'Bold Bharat Times logo, red and white' };
  const VIDEO = { id: 'vid-9', kind: 'video', mimeType: 'video/mp4', userId: OWNER.id, extractedText: 'A Hindi news channel screen' };

  it('the text model is told Leo really made the video in its earlier reply (no fake "video nahi bani" apology)', async () => {
    const { service, attachments } = makeService();
    attachments.generatedReplies.mockResolvedValue([
      { content: 'Ye raha aapka live news video!', media: [{ kind: 'video', mimeType: 'video/mp4', prompt: 'A TV screen showing a live news channel' }] },
    ]);
    const prepared: any = await service.prepare(
      {
        conversationId: CONV_ID,
        messages: [
          { role: 'user', content: 'news channel ki video banao' },
          { role: 'assistant', content: 'Ye raha aapka live news video!' },
          { role: 'user', content: 'thanks, isme kya kya dikh raha hai?' },
        ],
      },
      OWNER as any,
    );
    const leo = prepared.messages.find((m: any) => m.role === 'assistant');
    expect(leo.content).toContain('[Leo created a video in this reply and the user saw it. It shows: A TV screen showing a live news channel]');
    expect(SYSTEM_PROMPT).toContain("Never say it wasn't made");
  });

  it.each(['Bhai yee kya bna diya?', 'Bhai sunle meri plz', 'Bhai same hai', 'Yrr yee sab acha nhi lg rha tu bta kya karre?'])(
    'a complaint right after a logo ("%s") is answered in text when the intent model says none',
    async (text) => {
      const { service, images, attachments } = makeService();
      attachments.latestGeneratedImages.mockResolvedValue([LOGO]);
      images.intent.mockResolvedValue('none');
      const prepared = await service.prepare(ask(text), OWNER as any);
      expect('image' in prepared).toBe(false);
    },
  );

  it.each([
    "Don't create any image it's an order",
    'Brother before creating any image it will be good to discuss before creating it',
    'abhi image mat banao, pehle baat karte hain',
  ])('"%s" never makes a picture, even if the intent model says create', async (text) => {
    const { service, images, attachments } = makeService();
    attachments.latestGeneratedImages.mockResolvedValue([LOGO]);
    images.intent.mockResolvedValue('create');
    const prepared = await service.prepare(ask(text), OWNER as any);
    expect('image' in prepared).toBe(false);
    expect(images.intent).not.toHaveBeenCalled();
  });

  it('what the user asked Leo to remember ("discuss image ideas first") reaches the intent model', async () => {
    const { service, images, attachments, userMemory } = makeService();
    attachments.latestGeneratedImages.mockResolvedValue([LOGO]);
    userMemory.list.mockResolvedValue([{ id: 'm', content: 'Prefers to discuss image ideas with Leo before any image is created.', createdAt: new Date() }]);
    images.intent.mockResolvedValue('none');
    await service.prepare(ask('Reception wall as per drawing only'), OWNER as any);
    expect(images.intent.mock.calls[0][5]).toEqual(['Prefers to discuss image ideas with Leo before any image is created.']);
  });

  it('right after a video, "Hindi mein chahiye, Hindi audio" makes a new video even if the intent model says none', async () => {
    const { service, images, attachments } = makeService();
    attachments.latestGeneratedVideo.mockResolvedValue(VIDEO);
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare(ask('Bhai, Hindi mein Hindi chahiye Hindi. Hindi news, Hindi audio.'), OWNER as any);
    expect('video' in prepared).toBe(true);
  });

  it('right after a video, a question stays a text answer', async () => {
    const { service, images, attachments } = makeService();
    attachments.latestGeneratedVideo.mockResolvedValue(VIDEO);
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare(ask('isme audio Hindi mein hai kya?'), OWNER as any);
    expect('video' in prepared).toBe(false);
  });

  it('the video planner sees the attached photo, and a storyboard is not used as the first frame', async () => {
    const { service, attachments, videos, prisma } = makeService();
    (prisma.message as any).update = vi.fn().mockResolvedValue({});
    attachments.findOwned.mockResolvedValue(new Map([['a1', { id: 'a1', kind: 'image', mimeType: 'image/jpeg', userId: OWNER.id }]]));
    attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,BUILDING']);
    videos.plan.mockResolvedValue({ aspectRatio: '9:16', seconds: 10, audio: true, prompt: 'hands crocheting', reply: 'Ye raha aapka video!', blocked: false, method: 'llm', usePicture: false });
    const prepared = await service.prepare(
      { conversationId: CONV_ID, mode: 'video', messages: [{ role: 'user', content: 'Create a video for this story board of 10 seconds', attachmentIds: ['a1'] }] } as any,
      OWNER as any,
    );
    for await (const _ of service.streamVideo(prepared as any)) void _;
    expect(videos.plan.mock.calls[0][6]).toBe('data:image/jpeg;base64,BUILDING');
    expect(videos.generate.mock.calls[0][2]).toBeUndefined();
  });

  it('a failed text answer is saved, so the chat does not look like the reply was deleted', async () => {
    const { service, gateway, prisma } = makeService();
    gateway.stream.mockImplementation(async function* () {
      yield* [];
      throw new Error('Key limit exceeded');
    });
    const prepared = await service.prepareChat(ask('This video is not looking good I want something unique'), OWNER as any);
    await expect(async () => {
      for await (const _ of service.streamChat(prepared)) void _;
    }).rejects.toThrow();
    const saved = prisma.message.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.role === 'assistant');
    expect(saved.at(-1).content).toMatch(/couldn't answer/);
  });

  it('video chat titles are never cut to "Create a video of"', () => {
    const { service } = makeService();
    expect((service as any).heuristicTitle('Create a video of 10 second')).toBe('New Video Request');
    expect((service as any).heuristicTitle('Create a video for')).toBe('New Video Request');
    expect((service as any).heuristicTitle('create a video of a tiger in the rain')).toBe('A tiger in the');
  });
});

describe('projects', () => {
  it("a chat inside a project gets the project's instructions and files, before the conversation", async () => {
    const { service, projects } = makeService();
    projects.contextFor.mockResolvedValue({ projectId: 'p-1', message: { role: 'system', content: 'PROJECT: always answer in Hindi' }, tokens: 9 });
    const prepared = await service.prepareChat({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'draft the intro section' }] }, OWNER as any);
    // System messages reach the provider as one: the project part comes after Leo's own prompt
    const system = systemOf(prepared);
    expect(prepared.messages[0].role).toBe('system');
    expect(system.startsWith(CORE_SYSTEM_PROMPT)).toBe(true);
    expect(system.indexOf('PROJECT: always answer in Hindi')).toBeGreaterThan(CORE_SYSTEM_PROMPT.length);
    expect(userTextOf(prepared)).toBe('draft the intro section');
    expect(projects.contextFor).toHaveBeenCalledWith(OWNER.id, CONV_ID, undefined);
  });

  it("a greeting in a project still follows the project's instructions", async () => {
    const { service, projects } = makeService();
    projects.contextFor.mockResolvedValue({ projectId: 'p-1', message: { role: 'system', content: 'PROJECT: always answer in Hindi' }, tokens: 9 });
    const prepared = await service.prepareChat({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'hello' }] }, OWNER as any);
    const system = systemOf(prepared);
    expect(system.startsWith(GREETING_SYSTEM_PROMPT)).toBe(true);
    expect(system).toContain('PROJECT: always answer in Hindi');
  });

  it('a new chat started in a project is saved in it (only a project of the same user)', async () => {
    const { service, projects, prisma } = makeService();
    projects.ownedId.mockResolvedValue('p-1');
    await service.prepareChat({ conversationId: CONV_ID, projectId: 'p-1', messages: [{ role: 'user', content: 'hello' }] } as any, OWNER as any);
    expect(projects.ownedId).toHaveBeenCalledWith(OWNER.id, 'p-1');
    expect(prisma.conversation.upsert.mock.calls[0][0].create.projectId).toBe('p-1');
  });

  it('guests never look up projects', async () => {
    const { service, projects } = makeService();
    await service.prepareChat({ prompt: 'hello' });
    expect(projects.contextFor).not.toHaveBeenCalled();
  });
});

describe('pasted image prompts', () => {
  it('a written-out billboard prompt (no "create") goes to image creation, not a "use the + menu" text reply', async () => {
    const { service } = makeService();
    const prepared = await service.prepare(
      {
        conversationId: CONV_ID,
        messages: [{ role: 'user', content: 'A photorealistic large outdoor billboard on a highway, late afternoon golden hour lighting. The billboard structure is metal with two poles.' }],
      },
      OWNER as any,
    );
    expect('image' in prepared).toBe(true);
  });
});

describe('speed: lookups that do not depend on each other run at once', () => {
  it("Leo's recent pictures, its recent video and the user's memory are all asked for before any of them answers", async () => {
    const { service, attachments, userMemory } = makeService();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    attachments.latestGeneratedImages.mockImplementation(() => gate.then(() => []));
    attachments.latestGeneratedVideo.mockImplementation(() => gate.then(() => undefined));
    userMemory.list.mockImplementation(() => gate.then(() => []));
    const pending = service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'hello' }] }, OWNER as any);
    await new Promise((r) => setTimeout(r, 0));
    expect(attachments.latestGeneratedImages).toHaveBeenCalled();
    expect(attachments.latestGeneratedVideo).toHaveBeenCalled();
    expect(userMemory.list).toHaveBeenCalled();
    release();
    await pending;
    // Loaded once and reused for the answer, not asked for again
    expect(userMemory.list).toHaveBeenCalledTimes(1);
  });
});

describe('AiService: a Sudoku photo', () => {
  const FILE_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const ROWS = ['53..7....', '6..195...', '.98....6.', '8...6...3', '4..8.3..1', '7...2...6', '.6....28.', '...419..5', '....8..79'];
  const withPhoto = (content: string) => ({ messages: [{ role: 'user' as const, content, attachmentIds: [FILE_ID] }], conversationId: CONV_ID });

  function setup(reply = JSON.stringify({ rows: ROWS })) {
    const { service, attachments, router } = makeService(makePrisma(OWNER.id));
    attachments.findOwned.mockResolvedValue(new Map([[FILE_ID, { id: FILE_ID, name: 'sudoku.jpeg', kind: 'image' }]]));
    attachments.buildModelInput.mockResolvedValue({ messages: [], routerMessages: [], requiresVision: true, extraInputTokens: 800 });
    attachments.imageDataUrls.mockResolvedValue(['data:image/jpeg;base64,SUDOKU']);
    // The vision model is mocked: no real call
    const client = (service as any).client;
    client.isConfigured = () => true;
    client.complete.mockResolvedValue({ content: reply });
    return { service, client, router };
  }

  it('reads the grid from the photo and gives the model the verified solution', async () => {
    const { service, client } = setup();
    const prepared = await service.prepareChat(withPhoto('solve this sudoku and tell how u solve this step by step'), OWNER as any);
    const read = client.complete.mock.calls.find((c: any[]) => String(c[0].requestId).endsWith(':sudoku-picture'))[0];
    expect(read.messages[1].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,SUDOKU' } });
    const system = toldOf(prepared);
    expect(system).toContain('read from the picture');
    expect(system).toContain('5 3 4 | 6 7 8 | 9 1 2');
  });

  it('leaves other photos alone', async () => {
    const { service, client } = setup();
    const prepared = await service.prepareChat(withPhoto('what is in this photo?'), OWNER as any);
    expect(client.complete.mock.calls.some((c: any[]) => String(c[0].requestId).endsWith(':sudoku-picture'))).toBe(false);
    expect(toldOf(prepared)).not.toContain('Sudoku check');
  });

  it('answers normally when the photo cannot be read', async () => {
    const { service } = setup('{"rows": []}');
    const prepared = await service.prepareChat(withPhoto('solve this sudoku'), OWNER as any);
    expect(toldOf(prepared)).not.toContain('Sudoku check');
  });

  // Real chat, Dec 2026: the one vision model stalled on the photo, the read timed out and the
  // answer was the well-known example grid. Two strong models read at once; the first whole grid wins.
  it('reads the photo with the second model when the first one stalls', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation(async (p: any) => {
      if (p.model === 'anthropic/claude-sonnet-5.5') throw new Error('Request timed out');
      return { content: JSON.stringify({ rows: ROWS }) };
    });
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    const models = client.complete.mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.requestId.endsWith(':sudoku-picture'));
    expect(models.map((p: any) => p.model)).toEqual(['anthropic/claude-sonnet-5.5', 'moonshotai/kimi-k2.6']);
    // Sonnet copies digits without thinking (thinking made the first pass slow enough to time out)
    expect(models[0].reasoningEffort).toBe('none');
    expect(models[1].reasoningEffort).toBeUndefined();
    expect(toldOf(prepared)).toContain('5 3 4 | 6 7 8 | 9 1 2');
  });

  // Real chat, Dec 2026: the fast model put four lone digits one column right ("column 6 has two
  // 8s"), its read came back first and won, and the user was told the puzzle can't be solved
  const PHOTO = ['....7....', '..14287..', '..7...6..', '....3....', '.3.....1.', '79.....84', '....4....', '....8....', '826159473'];
  const MISREAD = ['.....7...', '..14287..', '..7...6..', '.....3...', '.3.....1.', '79.....84', '.....4...', '.....8...', '826159473'];
  const later = (ms: number, rows: string[]) => new Promise((r) => setTimeout(() => r({ content: JSON.stringify({ rows }) }), ms));

  it('uses the read that can be solved, not the misread that came back first', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation((p: any) =>
      p.requestId.endsWith(':sudoku-picture') ? (p.model === 'moonshotai/kimi-k2.6' ? later(1, MISREAD) : later(20, PHOTO)) : later(0, []),
    );
    const prepared = await service.prepareChat(withPhoto('solve this sudoku and tell me step by step how u solved'), OWNER as any);
    const system = systemText(prepared);
    expect(system).not.toContain("can't be solved");
    expect(system).toContain('. . . | . 7 . | . . .');
    expect(readCalls(client)).toHaveLength(2);
  });

  it('re-reads with a stronger model when every read breaks the rules', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation((p: any) =>
      !p.requestId.endsWith(':sudoku-picture') ? later(0, []) : p.requestId.includes(':sudoku-picture') && p.reasoningEffort === 'medium' ? later(1, PHOTO) : later(1, MISREAD),
    );
    const prepared = await service.prepareChat(withPhoto('solve this sudoku'), OWNER as any);
    const recheck = readCalls(client).map((c: any[]) => c[0]).find((p: any) => p.reasoningEffort === 'medium');
    expect(recheck.messages[0].content).toContain('column 6 has two 8s');
    expect(systemText(prepared)).not.toContain('Draft OCR reading');
    expect(systemText(prepared)).toContain('. . . | . 7 . | . . .');
  });

  it('shows the draft OCR grid and upgrades reasoning to high so the model fixes & solves when re-read fails too', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation((p: any) => (p.requestId.endsWith(':sudoku-picture') ? later(1, MISREAD) : later(0, [])));
    const prepared = await service.prepareChat(withPhoto('solve this sudoku'), OWNER as any);
    const system = systemText(prepared);
    expect(system).toContain('column 6 has two 8s');
    expect(system).toContain('```\n. . . | . . 7 | . . .');
    expect(system).toContain('ALWAYS output both the corrected puzzle grid and the complete solved grid');
    expect(prepared.decision.classification.complexity).toBe('high');
    expect(prepared.decision.reasoningEffort).toBe('high');
    // The two quick reads and one re-check, no more
    expect(readCalls(client)).toHaveLength(3);
  });

  it('does not wait for the slower model once a read has exactly one solution', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation((p: any) =>
      !p.requestId.endsWith(':sudoku-picture') ? later(0, []) : p.model === 'moonshotai/kimi-k2.6' ? later(1, ROWS) : new Promise(() => {}),
    );
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    expect(systemText(prepared)).toContain('5 3 4 | 6 7 8 | 9 1 2');
  });

  it('still forbids a made-up grid when no model can read the photo', async () => {
    const { service, client } = setup();
    client.complete.mockRejectedValue(new Error('Request timed out'));
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    const system = toldOf(prepared);
    expect(system).toContain('could not read it automatically');
    expect(system).toContain('Never give a well-known example Sudoku');
    expect(prepared.decision.webSearchOnDemand).toBeFalsy();
  });

  it('falls back to the stronger re-check model when first reads return malformed rows', async () => {
    const { service, client } = setup();
    client.complete.mockImplementation(async (p: any) => {
      if (!p.requestId.endsWith(':sudoku-picture')) return { content: '' };
      if (p.model === 'anthropic/claude-sonnet-5.5') return { content: JSON.stringify({ rows: PHOTO }) };
      return { content: JSON.stringify({ rows: ['.................', ...PHOTO.slice(1)] }) };
    });
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    expect(readCalls(client).map((c: any[]) => c[0].model)).toContain('anthropic/claude-sonnet-5.5');
    expect(readCalls(client)[0][0].jsonMode).toBe(true);
    expect(systemText(prepared)).toContain('. . . | . 7 . | . . .');
  });

  it('promotes a strong multimodal model when the Sudoku picture could not be read automatically', async () => {
    const { service, client } = setup();
    const sonnet = {
      id: 'anthropic/claude-sonnet-5.5',
      displayName: 'Claude Sonnet 5.5',
      family: 'claude',
      tier: 'premium',
      available: true,
      multimodal: true,
      contextWindow: 1_000_000,
      quality: { logical: 9 },
      pricing: { source: 'live' },
    };
    const lite = {
      id: 'google/gemini-2.5-flash-lite',
      displayName: 'Gemini 2.5 Flash Lite',
      family: 'gemini',
      tier: 'economy',
      available: true,
      multimodal: true,
      contextWindow: 1_000_000,
      quality: { logical: 5 },
      pricing: { source: 'live' },
    };
    (service as any).registry = { getModels: () => [lite, sonnet] };
    (service as any).router.route.mockResolvedValueOnce({
      requestId: 'req-sudoku',
      classification: { taskType: 'mathematical', complexity: 'low', estimatedInputTokens: 1000, estimatedOutputTokens: 300 },
      selected: { model: lite, taskQuality: 5, estimatedInputTokens: 1000, estimatedOutputTokens: 300, estimatedCostUsd: 0.001, pricingSource: 'live' },
      fallbacks: [],
      candidates: [],
      reason: 'test',
    });
    client.complete.mockRejectedValue(new Error('Request timed out'));
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    expect(prepared.decision.selected.model.id).toBe('anthropic/claude-sonnet-5.5');
    expect(prepared.decision.classification.complexity).toBe('high');
    expect(prepared.decision.reasoningEffort).toBe('high');
    expect(prepared.decision.showThinking).toBe(true);
  });

  it('promotes the high multimodal model and raises low complexity even when the Sudoku picture was read cleanly', async () => {
    const { service } = setup();
    const sonnet = {
      id: 'anthropic/claude-sonnet-5.5',
      displayName: 'Claude Sonnet 5.5',
      family: 'claude',
      tier: 'premium',
      available: true,
      multimodal: true,
      contextWindow: 1_000_000,
      quality: { logical: 9 },
      pricing: { source: 'live' },
    };
    const haiku = {
      id: 'anthropic/claude-haiku-5.5',
      displayName: 'Claude Haiku 5.5',
      family: 'claude',
      tier: 'economy',
      available: true,
      multimodal: true,
      contextWindow: 200_000,
      quality: { logical: 8 },
      pricing: { source: 'live' },
    };
    (service as any).registry = { getModels: () => [haiku, sonnet] };
    (service as any).router.route.mockResolvedValueOnce({
      requestId: 'req-sudoku-ok',
      classification: { taskType: 'mathematical', complexity: 'low', estimatedInputTokens: 1000, estimatedOutputTokens: 300 },
      selected: { model: haiku, taskQuality: 8, estimatedInputTokens: 1000, estimatedOutputTokens: 300, estimatedCostUsd: 0.001, pricingSource: 'live' },
      fallbacks: [],
      candidates: [],
      reason: 'test',
    });
    const prepared = await service.prepareChat(withPhoto('solve'), OWNER as any);
    expect(prepared.decision.selected.model.id).toBe('anthropic/claude-sonnet-5.5');
    expect(prepared.decision.classification.complexity).toBe('medium');
  });

  it('adds nothing when the photo is not a Sudoku', async () => {
    const { service } = setup('{"rows": []}');
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    expect(toldOf(prepared)).not.toContain('Sudoku check');
    expect(toldOf(prepared)).not.toContain('could not read it automatically');
  });

  const readCalls = (client: any) => client.complete.mock.calls.filter((c: any[]) => String(c[0].requestId).endsWith(':sudoku-picture'));
  const systemText = toldOf;

  // Real chat, Dec 2026: "solve this" + a Sudoku photo was answered with a made-up grid
  it('reads a photo sent with just "solve this"', async () => {
    const { service, client } = setup();
    const prepared = await service.prepareChat(withPhoto('solve this'), OWNER as any);
    expect(readCalls(client).length).toBeGreaterThan(0);
    expect(systemText(prepared)).toContain('5 3 4 | 6 7 8 | 9 1 2');
  });

  // Real chat, Dec 2026: a Sudoku photo sent alone got web results about "image summarizer tools"
  it('reads a photo sent without text, and does not search the web for it', async () => {
    const { service, client } = setup();
    const prepared = await service.prepareChat(withPhoto(''), OWNER as any);
    expect(readCalls(client).length).toBeGreaterThan(0);
    expect(prepared.decision.webSearch).toBeFalsy();
    expect(prepared.decision.webSearchOnDemand).toBeFalsy();
  });

  // Real chat, Dec 2026: "ok give me final solve sudoku" got "please upload the image" though it was sent earlier
  it('reads the photo sent earlier when a follow-up asks to solve the Sudoku', async () => {
    const { service, client, router } = setup();
    const prepared = await service.prepareChat(
      {
        messages: [
          { role: 'user', content: 'solve this', attachmentIds: [FILE_ID] },
          { role: 'assistant', content: 'Here is the solved Sudoku puzzle: …' },
          { role: 'user', content: 'you mean solved by u sudoku is not correct' },
          { role: 'assistant', content: 'Yes, my earlier grid was wrong.' },
          { role: 'user', content: 'ok give me final solve sudoku' },
        ],
        conversationId: CONV_ID,
      } as any,
      OWNER as any,
    );
    expect(readCalls(client).length).toBeGreaterThan(0);
    const system = systemText(prepared);
    expect(system).toContain('5 3 4 | 6 7 8 | 9 1 2');
    expect(system).toContain('never ask the user to upload it again');
    expect(prepared.decision.webSearchOnDemand).toBeFalsy();
    // The photo was sent earlier: it does not make this an "Image + text" question
    expect((router.route.mock.calls as any[])[0][0].filesInLatestMessage).toBe(false);
  });

  it('does not re-read an earlier photo for an unrelated follow-up', async () => {
    const { service, client } = setup();
    const prepared = await service.prepareChat(
      {
        messages: [
          { role: 'user', content: 'solve this sudoku', attachmentIds: [FILE_ID] },
          { role: 'assistant', content: 'Here is the solved Sudoku puzzle: …' },
          { role: 'user', content: 'ok tell what is the capital of france' },
        ],
        conversationId: CONV_ID,
      } as any,
      OWNER as any,
    );
    expect(readCalls(client)).toHaveLength(0);
    expect(systemText(prepared)).not.toContain('Sudoku check');
  });
});

describe('context for picture requests (follow-ups and earlier messages)', () => {
  const chat = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 1 ? 'My brand is Chai Point, colours orange and green' : `message ${i}` }));

  it('the planner reads up to 12 earlier messages (the intent check only 4), newest kept first within a budget', () => {
    const messages = [...chat(12), { role: 'user', content: 'ab mera logo bana do' }];
    expect(recentContext(messages)).not.toContain('Chai Point');
    expect(conversationContext(messages)).toContain('Chai Point');
    expect(conversationContext(messages)).not.toContain('ab mera logo bana do');
    // A long chat: the oldest lines are dropped first, the newest always kept
    const long = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `${i} ${'x'.repeat(390)}` }));
    const ctx = conversationContext(long);
    expect(ctx.length).toBeLessThanOrEqual(3600);
    expect(ctx).toContain('User: 18 ');
    expect(ctx).not.toContain('User: 7 ');
  });

  it("keeps more of Leo's reply right before the request, without dropping older messages for it", () => {
    const reply = `Leo answer ${'y'.repeat(1500)} THE FIX`;
    const messages = [...chat(10), { role: 'assistant', content: reply }, { role: 'user', content: 'give edit image' }];
    const ctx = conversationContext(messages);
    expect(ctx).toContain('THE FIX');
    expect(ctx).toContain('Chai Point');
    // Only the latest one: an older long reply is still cut at 400 characters
    const older = [{ role: 'assistant', content: reply }, { role: 'user', content: 'ok' }, { role: 'user', content: 'now' }];
    expect(conversationContext(older)).not.toContain('THE FIX');
  });

  it('adds the chat summary and what the user told Leo before', () => {
    expect(withEarlierContext('User: hi', 'They run a bakery called Crumbs.', ['Prefers pastel colours'])).toBe(
      '(Earlier in this chat, summarised: They run a bakery called Crumbs.)\n(What the user told Leo before: Prefers pastel colours)\nUser: hi',
    );
    expect(withEarlierContext('User: hi', null, [])).toBe('User: hi');
    expect(withEarlierContext('', '  ', [])).toBe('');
  });

  it('a follow-up continues Leo’s latest picture, else the request before', () => {
    const messages = [{ role: 'user', content: 'logo for Brew Haven cafe' }, { role: 'assistant', content: 'Here it is' }, { role: 'user', content: 'ek aur' }];
    expect(followUpSubject(messages, [{ extractedText: 'A minimal coffee-cup logo, "Brew Haven"' }])).toBe('A minimal coffee-cup logo, "Brew Haven"');
    expect(followUpSubject(messages, [])).toBe('logo for Brew Haven cafe');
    expect(followUpSubject([{ role: 'user', content: 'ek aur' }], [])).toBeUndefined();
  });

  const collect = async (gen: AsyncGenerator<any>) => {
    const out: any[] = [];
    for await (const e of gen) out.push(e);
    return out;
  };

  it('an image in a long chat: the planner gets the summary, saved preferences, earlier messages and the follow-up subject', async () => {
    const { service, images, userMemory, attachments } = makeService(makePrisma(OWNER.id, 'Chat', 'The user runs Chai Point, a tea shop in Pune.'));
    userMemory.list.mockResolvedValue([{ id: 'm1', content: 'Likes minimal designs', createdAt: new Date() }]);
    attachments.latestGeneratedImages.mockResolvedValue([{ id: 'img-0', kind: 'image', userId: OWNER.id, extractedText: 'A minimal tea cup logo, orange and green' }]);
    const messages = [...chat(10), { role: 'user', content: 'ek aur logo bana do' }];
    const prepared = await service.prepare({ conversationId: CONV_ID, messages, mode: 'image' } as any, OWNER as any);
    await collect(service.streamImage(prepared as any));
    const [, , , , , context, , subject] = images.plan.mock.calls[0];
    expect(context).toContain('Earlier in this chat, summarised: The user runs Chai Point');
    expect(context).toContain('Likes minimal designs');
    expect(context).toContain('My brand is Chai Point, colours orange and green');
    expect(subject).toBe('A minimal tea cup logo, orange and green');
  });

  it('after an image reply is saved, the long-chat summary is refreshed (as after a text reply)', async () => {
    const { service } = makeService();
    const refresh = vi.spyOn((service as any).memory, 'refreshInBackground').mockImplementation(() => undefined);
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'a cat' }], mode: 'image' } as any, OWNER as any);
    await collect(service.streamImage(prepared as any));
    expect(refresh).toHaveBeenCalledWith(CONV_ID);
  });

  it('logs the kind of picture that chose the model in the request log', async () => {
    const { service, images, tracker } = makeService();
    images.plan.mockResolvedValue({
      style: 'logo', aspectRatio: '1:1', prompt: 'p', reply: 'r', blocked: false, method: 'llm',
      promptType: { id: 16, family: 'Marketing & Graphic Design', name: 'Logo', similarity: 0.52, score: 9.5 },
    });
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'logo' }], mode: 'image' } as any, OWNER as any);
    await collect(service.streamImage(prepared as any));
    expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ promptType: 'Logo', promptTypeSimilarity: 0.52, promptTypeRouted: true });
    expect(tracker.recordImage.mock.calls[0][1].reason).toContain('type #16 Logo');
  });
});

describe('presentations (PowerPoint)', () => {
  const SONNET = { id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5', available: true, contextWindow: 1_000_000, quality: { writing: 9.5 }, pricing: { source: 'live' } };
  const route = async () => ({ ...fakeDecision, classification: { taskType: 'writing', complexity: 'medium', estimatedInputTokens: 900 } });
  const withSonnet = (prisma = makePrisma()) => {
    const made = makeService(prisma, route);
    (made.service as any).registry = { getModels: () => [SONNET], computeCost: () => 0.05 };
    return made;
  };
  const ask = (messages: { role: 'user' | 'assistant'; content: string }[], extra: Record<string, unknown> = {}) => ({ conversationId: CONV_ID, messages, ...extra });
  const DECK = '```pptx\ntheme: corporate\n# AI in India\nlayout: cover\nphoto: Engineers in a bright office\n# Growth\nlayout: points\n- Jobs: more roles\n```';
  const streamOf = (chunks: string[]) =>
    async function* () {
      yield { type: 'model', candidate: fakeDecision.selected };
      for (const c of chunks) yield { type: 'delta', content: c };
      yield { type: 'done', result: { content: chunks.join(''), candidate: fakeDecision.selected, usage: {}, aborted: false } };
    };

  it('a presentation is written by Sonnet with the slides rules; the router\'s pick is the backup', async () => {
    const { service } = withSonnet();
    const prepared = await service.prepareChat(ask([{ role: 'user', content: 'AI pe 5 slide ki ppt bana do' }]), OWNER as any);
    expect(prepared.decision.selected.model.id).toBe('anthropic/claude-sonnet-5.5');
    expect(prepared.decision.fallbacks.map((f: any) => f.model.id)).toEqual(['openai/gpt-oss-20b']);
    expect(prepared.decision.maxOutputTokens).toBe(16_000);
    expect(prepared.progressLabel).toBe('Making your slides');
    expect(systemOf(prepared)).toContain('## Presentations (PowerPoint)');
    expect(systemOf(prepared)).not.toContain('## Written & downloadable files');
    expect(prepared.slides).toEqual({ userId: OWNER.id, photos: new Set() });
  });

  it('other messages, and a model the user picked, keep the router\'s choice', async () => {
    const { service } = withSonnet();
    const poem = await service.prepareChat(ask([{ role: 'user', content: 'help me write a poem' }]), OWNER as any);
    expect(poem.decision.selected.model.id).toBe('openai/gpt-oss-20b');
    expect(poem.slides).toBeUndefined();
    const pinned = await service.prepareChat(ask([{ role: 'user', content: 'AI pe 5 slide ki ppt bana do' }], { model: 'openai/gpt-oss-120b' }), OWNER as any);
    expect(pinned.decision.selected.model.id).toBe('openai/gpt-oss-20b');
  });

  it('"ppt with images bana do" is a presentation, not a picture', async () => {
    const { service, images } = withSonnet();
    const prepared = await service.prepare(ask([{ role: 'user', content: 'AI pe ek ppt with images bana do' }]) as any, OWNER as any);
    expect('image' in prepared).toBe(false);
    expect((prepared as any).slides).toBeDefined();
    expect(images.plan).not.toHaveBeenCalled();
  });

  it('"dark theme karo" right after a deck changes that deck, with Sonnet, keeping its photos', async () => {
    const { service } = withSonnet();
    const id = '0b6f2c1e-4a3d-4f0e-9a51-6d2b8c7e1f00';
    const deck = DECK.replace('bright office', `bright office [ready:${id}]`);
    const prepared = await service.prepareChat(
      ask([{ role: 'user', content: 'AI pe ppt bana do' }, { role: 'assistant', content: `Ye rahi PPT.\n\n${deck}` }, { role: 'user', content: 'dark theme karo' }]),
      OWNER as any,
    );
    expect(prepared.decision.selected.model.id).toBe('anthropic/claude-sonnet-5.5');
    expect(prepared.slides?.photos).toEqual(new Set([id]));
  });

  it('a photo line starts the photo while the deck is written; it is saved under the id in the deck and joins the reply', async () => {
    const prisma = makePrisma();
    const { service, gateway, images, attachments, quota, tracker } = withSonnet(prisma);
    gateway.stream.mockImplementation(streamOf(['Ye rahi aapki PPT.\n\n', DECK.slice(0, 70), DECK.slice(70)]));
    const prepared = await service.prepareChat(ask([{ role: 'user', content: 'AI pe 2 slide ki ppt bana do' }]), OWNER as any);
    const events: any[] = [];
    for await (const ev of service.streamChat(prepared)) events.push(ev);

    const shown = events.filter((e) => e.type === 'chunk').map((e) => e.content).join('');
    const id = /photo: Engineers in a bright office \[ready:([0-9a-f-]{36})\]\n/.exec(shown)?.[1];
    expect(id).toBeDefined();
    expect(images.generate).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: '3:4', rankedModelIds: ['google/gemini-nano-banana-2.1'] }), 'free', [], expect.anything());
    expect(quota.reserveMedia).toHaveBeenCalledWith(expect.anything(), 'image');
    expect(attachments.createGenerated).toHaveBeenCalledWith(OWNER.id, expect.any(Buffer), 'image/png', expect.stringMatching(/^leo-slide-/), 'Engineers in a bright office', { id, kind: 'slide' });
    expect(attachments.linkToMessage).toHaveBeenLastCalledWith(OWNER.id, [id], prepared.replyId);
    expect(tracker.recordImage.mock.calls[0][1]).toMatchObject({ status: 'success', finalModel: 'google/gemini-nano-banana-2.1' });
    expect(events).toContainEqual({ type: 'status', status: 'generating_image', label: 'Adding photos to your slides…' });
    expect(prisma.message.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ role: 'assistant', content: shown }) });
    expect(prisma.message.update).not.toHaveBeenCalled();
  });

  it('a photo that could not be made: its mark comes off the saved deck and the picture is not counted', async () => {
    const prisma = makePrisma();
    const { service, gateway, images, attachments, quota } = withSonnet(prisma);
    images.generate.mockRejectedValue(new Error('provider down'));
    gateway.stream.mockImplementation(streamOf(['Ye rahi aapki PPT.\n\n', DECK]));
    const prepared = await service.prepareChat(ask([{ role: 'user', content: 'AI pe 2 slide ki ppt bana do' }]), OWNER as any);
    for await (const _ of service.streamChat(prepared)) void _;

    expect(attachments.createGenerated).not.toHaveBeenCalled();
    expect(quota.releaseMedia).toHaveBeenCalledWith('image:key');
    const saved = prisma.message.update.mock.calls.at(-1)?.[0];
    expect(saved?.where).toEqual({ id: prepared.replyId });
    expect(saved?.data.content).toContain('photo: Engineers in a bright office\n');
    expect(saved?.data.content).not.toContain('[ready:');
  });

  it('no photos outside a saved chat: the slides are drawn without', async () => {
    const { service, gateway, images } = withSonnet();
    gateway.stream.mockImplementation(streamOf([DECK]));
    const prepared = await service.prepareChat({ messages: [{ role: 'user', content: 'AI pe 2 slide ki ppt bana do' }] }, OWNER as any);
    let shown = '';
    for await (const ev of service.streamChat(prepared)) if (ev.type === 'chunk') shown += ev.content;
    expect(images.generate).not.toHaveBeenCalled();
    expect(shown).toContain('photo: Engineers in a bright office\n');
    expect(shown).not.toContain('[ready:');
  });
});

describe('a scene with no picture or video named ("create a man standing on truck roof")', () => {
  const QUESTION = 'Would you like an image or a video of this? Just reply "image" or "video" and I\'ll make it.';
  const scene = "create a cat on car's hood...";
  const collect = async (gen: AsyncGenerator<any>) => {
    const out: any[] = [];
    for await (const e of gen) out.push(e);
    return out;
  };

  it('Leo asks whether it should be an image or a video, without calling a model for the answer', async () => {
    const { service, images, gateway } = makeService();
    images.intent.mockResolvedValue('create');
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: scene }] } as any, OWNER as any);
    expect('image' in prepared || 'video' in prepared).toBe(false);
    const events = await collect(service.streamChat(prepared as any));
    expect(events.filter((e) => e.type === 'chunk').map((e) => e.content).join('')).toBe(QUESTION);
    expect(gateway.stream).not.toHaveBeenCalled();
    expect(images.generate).not.toHaveBeenCalled();
  });

  it('asks in Hinglish for a Hinglish message, and also when the intent model reads a clip', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('video');
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'ek ladka bike chalate hue bana do' }] } as any, OWNER as any);
    expect((prepared as any).fixedReply).toMatch(/^Aap iski image chahte ho ya video\?/);
  });

  it('something that is not a scene ("create a plan for my trip") is answered as before', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('none');
    const prepared = await service.prepare({ conversationId: CONV_ID, messages: [{ role: 'user', content: 'create a plan for my Goa trip' }] } as any, OWNER as any);
    expect((prepared as any).fixedReply).toBeUndefined();
  });

  it('a guest is not asked (guests cannot make pictures)', async () => {
    const { service, images } = makeService();
    images.intent.mockResolvedValue('create');
    const prepared = await service.prepare({ messages: [{ role: 'user', content: scene }] } as any);
    expect((prepared as any).fixedReply).toBeUndefined();
    expect(images.intent).not.toHaveBeenCalled();
  });

  const answered = (answer: string) => ({
    conversationId: CONV_ID,
    messages: [
      { role: 'user', content: scene },
      { role: 'assistant', content: QUESTION },
      { role: 'user', content: answer },
    ],
  });

  it('"image": the picture of the scene asked for before is made', async () => {
    const { service, images } = makeService();
    const prepared = await service.prepare(answered('image') as any, OWNER as any);
    expect('image' in prepared).toBe(true);
    expect(images.intent).not.toHaveBeenCalled();
    await collect(service.streamImage(prepared as any));
    const [, , , , , context] = images.plan.mock.calls[0];
    expect(context).toContain(`Make what the user asked for just before: "${scene}"`);
  });

  it('"video": a clip of that scene is made', async () => {
    const { service } = makeService();
    const prepared = await service.prepare(answered('video') as any, OWNER as any);
    expect('video' in prepared).toBe(true);
    expect((prepared as any).video.context).toContain(`Make what the user asked for just before: "${scene}"`);
  });
});
