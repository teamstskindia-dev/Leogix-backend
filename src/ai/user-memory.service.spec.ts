import { explicitFacts, UserMemoryService } from './user-memory.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';

const USER = 'user-1';

function makeService(existing: { id: string; content: string }[] = [], reply = '{"add": [], "remove": []}') {
  const prisma = {
    userMemory: {
      findMany: vi.fn().mockResolvedValue(existing.map((m) => ({ ...m, createdAt: new Date() }))),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const client = { isConfigured: () => true, complete: vi.fn().mockResolvedValue({ content: reply }) };
  return { service: new UserMemoryService(prisma as any, client as any, loadRoutingConfig({})), prisma, client };
}

describe('UserMemoryService', () => {
  it.each([
    'mujhe buddy naam se bulao',
    'call me buddy from now on',
    'My name is Arjun',
    "I'm a teacher in Pune",
    'yaad rakhna mujhe short answers pasand hain',
    'please remember that my company is TSK India',
    'forget that I live in Delhi',
    'मेरा नाम राहुल है',
  ])('checks memorable messages: %s', (text) => {
    expect(UserMemoryService.isWorthChecking(text)).toBe(true);
  });

  it.each(['Hey hello this side Amit do you now about me', 'Amit here, from Pune', 'main Amit hu'])(
    'checks however people introduce themselves: %s',
    (text) => {
      expect(UserMemoryService.isWorthChecking(text)).toBe(true);
    },
  );

  it.each(['hi', 'ok thanks', 'Hello!', 'yes'])(
    'skips bare greetings and one-word replies: %s',
    (text) => {
      expect(UserMemoryService.isWorthChecking(text)).toBe(false);
      expect(UserMemoryService.isWorthChecking(text, 'all')).toBe(false);
    },
  );

  it.each(['explain react hooks with an example', 'write a leave application for tomorrow', 'aaj ka weather kaisa hai'])(
    'makes no extra model call for ordinary questions unless MEMORY_LEARN_MODE=all: %s',
    (text) => {
      expect(UserMemoryService.isWorthChecking(text)).toBe(false);
      expect(UserMemoryService.isWorthChecking(text, 'all')).toBe(true);
    },
  );

  it('saves a new preference', async () => {
    const { service, prisma } = makeService([], `{"add": ["Wants to be called 'buddy'."], "remove": []}`);
    expect(await service.learn(USER, 'mujhe buddy naam se bulao')).toEqual({ added: 1, removed: 0 });
    expect(prisma.userMemory.createMany).toHaveBeenCalledWith({ data: [{ userId: USER, content: "Wants to be called 'buddy'." }] });
  });

  it('replaces an old fact and ignores unknown ids or duplicates', async () => {
    const existing = [
      { id: 'a', content: 'Lives in Delhi.' },
      { id: 'b', content: 'Prefers short answers.' },
    ];
    const { service, prisma } = makeService(existing, '{"add": ["Lives in Pune.", "Prefers short answers."], "remove": ["a", "zzz"]}');
    expect(await service.learn(USER, 'I moved to Pune')).toEqual({ added: 1, removed: 1 });
    expect(prisma.userMemory.deleteMany).toHaveBeenCalledWith({ where: { userId: USER, id: { in: ['a'] } } });
    expect(prisma.userMemory.createMany.mock.calls[0][0].data).toEqual([{ userId: USER, content: 'Lives in Pune.' }]);
  });

  it('shows the model the current memory so it can update it', async () => {
    const { service, client } = makeService([{ id: 'a', content: 'Lives in Delhi.' }]);
    await service.learn(USER, 'forget where I live');
    expect(client.complete.mock.calls[0][0].messages[1].content).toContain('[a] Lives in Delhi.');
  });

  it('formats memory for the model, or adds nothing when empty', () => {
    const { service } = makeService();
    expect(service.contextMessage([])).toBeUndefined();
    const msg = service.contextMessage([{ id: 'a', content: "Wants to be called 'buddy'.", createdAt: new Date() }]);
    expect(msg?.content).toContain("- Wants to be called 'buddy'.");
  });

  it('only deletes the user own memories', async () => {
    const { service, prisma } = makeService();
    await service.remove(USER, 'a');
    expect(prisma.userMemory.deleteMany).toHaveBeenCalledWith({ where: { id: 'a', userId: USER } });
  });
});

describe('explicitFacts (name safety net)', () => {
  it.each([
    ['Hey my name is akshay u can call me dude', ["User's name is Akshay.", "Wants to be called 'dude'."]],
    ['Hey hello this side Amit do you now about me', ["User's name is Amit."]],
    ['mera naam Rahul hai', ["User's name is Rahul."]],
    ['mujhe buddy naam se bulao', ["Wants to be called 'buddy'."]],
    ['Amit here, from Pune', ["User's name is Amit."]],
  ])('%s', (text, facts) => {
    expect(explicitFacts(text)).toEqual(facts);
  });

  it.each(['hi dost how r u', 'I am a software engineer', 'my name is not important', 'what is here?'])('nothing from: %s', (text) => {
    expect(explicitFacts(text)).toEqual([]);
  });

  it('adds the name even if the model forgets it, without duplicating what it found', async () => {
    const { service, prisma } = makeService([], '{"add": ["Is a software engineer."], "remove": []}');
    await service.learn(USER, 'Hey my name is akshay u can call me dude, i am a software engineer');
    expect(prisma.userMemory.createMany.mock.calls[0][0].data.map((d: any) => d.content)).toEqual([
      'Is a software engineer.',
      "User's name is Akshay.",
      "Wants to be called 'dude'.",
    ]);
  });
});
