// Router + prompt types; the pgvector search is replaced by a fake (no embedding calls)
import { LlmRouterService } from '../llm-router.service.js';
import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from '../routing-fixtures.spec.js';
import type { PromptTypeMatch, RouteRequest } from '../llm.types.js';
import type { PromptTypeService } from './prompt-type.service.js';

const SONNET = 'anthropic/claude-sonnet-5.5';
const KIMI = 'moonshotai/kimi-k2.6';
const QWEN_CODER = 'qwen/qwen3-coder-30b-a3b-instruct';
const DEEPSEEK_V3 = 'deepseek/deepseek-v3.2';
const HAIKU = 'anthropic/claude-haiku-5.5';

const HARD_PROMPT =
  'Find the race conditions in this distributed application and propose a scalable, production-ready solution with a detailed architecture.';

const coding = (percents: [string, number][]): PromptTypeMatch => ({
  types: [{ id: 37, family: 'Task type', name: 'Coding', similarity: 0.62 }],
  models: percents.map(([modelId, percent]) => ({ modelId, percent, inputPerMTok: 1, outputPerMTok: 2 })),
});

function stackWith(match: PromptTypeMatch | null, env: Record<string, string> = {}) {
  const stack = makeRoutingStack(env);
  const promptTypes = { match: vi.fn().mockResolvedValue(match) };
  const router = new LlmRouterService(
    stack.registry,
    stack.classifier,
    stack.families,
    stack.versions,
    stack.optimizer,
    stack.config,
    promptTypes as unknown as PromptTypeService,
  );
  const route = (text: string, extra: Partial<RouteRequest> = {}) =>
    router.route({ requestId: 'r', messages: [userMsg(text)], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free', ...extra });
  return { ...stack, router, route, promptTypes };
}

const CODING_MODELS: [string, number][] = [
  [SONNET, 40],
  [KIMI, 30],
  [QWEN_CODER, 20],
  [DEEPSEEK_V3, 10],
];

describe('routing by prompt types', () => {
  it('picks the highest-percentage model the plan allows', async () => {
    const { route } = stackWith(coding(CODING_MODELS));
    const decision = await route(HARD_PROMPT, { userTier: 'pro' });
    expect(decision.selected.model.id).toBe(SONNET);
    expect(decision.fallbacks.map((f) => f.model.id)).toEqual([KIMI, QWEN_CODER, DEEPSEEK_V3]);
    expect(decision.promptTypes?.types[0].name).toBe('Coding');
    expect(decision.reason).toMatch(/^prompt types: #37 Coding \(0\.62\)/);
  });

  it('best model mode (default): the #1 model answers on every plan, even a simple request from a free user or guest', async () => {
    const { route } = stackWith(coding(CODING_MODELS));
    for (const userTier of ['guest', 'free', 'pro'] as const) {
      const decision = await route('write a function to reverse a string', { userTier });
      expect(decision.classification.complexity).toBe('low');
      expect(decision.selected.model.id).toBe(SONNET);
      expect(decision.fallbacks.map((f) => f.model.id)).toEqual([KIMI, QWEN_CODER, DEEPSEEK_V3]);
    }
  });

  it('best model mode: the next model when the #1 is over the safety cap or cannot handle the request', async () => {
    // A $0 cap: nothing fits, the four layers decide
    const capped = stackWith(coding(CODING_MODELS), { ROUTER_PROMPT_TYPES_MAX_COST_USD: '0' });
    expect((await capped.route(HARD_PROMPT)).promptTypes).toBeUndefined();
    // An attached picture: only models that read images, even in best model mode
    const vision = stackWith(coding([[DEEPSEEK_V3, 60], [HAIKU, 40]]));
    expect((await vision.route('what is wrong in this screenshot', { requiresVision: true })).selected.model.id).toBe(HAIKU);
  });

  it('ROUTER_PROMPT_TYPES_BEST_MODEL=false: a simple request from a free user stays on an economy model', async () => {
    const { route } = stackWith(coding(CODING_MODELS), { ROUTER_PROMPT_TYPES_BEST_MODEL: 'false' });
    const decision = await route('write a function to reverse a string', { userTier: 'free' });
    expect(decision.classification.complexity).toBe('low');
    expect(decision.selected.model.id).toBe(QWEN_CODER);
    expect(decision.candidates.every((c) => c.model.tier === 'economy')).toBe(true);
  });

  it('only uses models that can read the attached image', async () => {
    const { route, promptTypes } = stackWith(coding([[DEEPSEEK_V3, 60], [HAIKU, 40]]));
    const decision = await route('what is wrong in this screenshot', { requiresVision: true });
    expect(promptTypes.match).toHaveBeenCalledWith('what is wrong in this screenshot', { vision: true, documents: false }, 'r');
    expect(decision.selected.model.id).toBe(HAIKU);
  });

  it('answers with the prompt types instead of the Auto Router', async () => {
    const { route } = stackWith(coding(CODING_MODELS), { ROUTER_ENGINE: 'openrouter-auto' });
    const decision = await route(HARD_PROMPT, { userTier: 'pro' });
    expect(decision.selected.model.autoRouter).toBeUndefined();
    expect(decision.selected.model.id).toBe(SONNET);
  });

  it('falls back to the four layers when no type matches', async () => {
    const withTypes = stackWith(null);
    const without = makeRoutingStack();
    const text = 'explain the difference between TCP and UDP';
    const a = await withTypes.route(text);
    const b = await without.router.route({ requestId: 'r', messages: [userMsg(text)], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free' });
    expect(a.selected.model.id).toBe(b.selected.model.id);
    expect(a.promptTypes).toBeUndefined();
  });

  it('picks the high multimodal model on fallback when an image is attached and prompt types do not match', async () => {
    const { route } = stackWith(null);
    const decision = await route('solve this', { requiresVision: true, userTier: 'free' });
    expect(decision.selected.model.id).toBe(SONNET);
    expect(decision.selected.model.tier).toBe('premium');
  });

  it('ROUTER_PROMPT_TYPES_BEST_MODEL=false: falls back to the four layers when none of the type models may be used', async () => {
    // A guest's simple request may only use economy models; these are all above that
    const { route } = stackWith(coding([[SONNET, 60], [KIMI, 40]]), { ROUTER_PROMPT_TYPES_BEST_MODEL: 'false' });
    const decision = await route('hello, write a haiku about rain', { userTier: 'guest' });
    expect(decision.promptTypes).toBeUndefined();
    expect(decision.selected.model.tier).toBe('economy');
  });

  it('does not look up prompt types for a pinned model', async () => {
    const { route, promptTypes } = stackWith(coding(CODING_MODELS));
    const decision = await route('hi', { pinnedModelId: 'openai/gpt-oss-120b' });
    expect(promptTypes.match).not.toHaveBeenCalled();
    expect(decision.selected.model.id).toBe('openai/gpt-oss-120b');
  });
});
