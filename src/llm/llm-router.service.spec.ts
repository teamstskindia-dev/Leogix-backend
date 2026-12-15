import { FREE_MODEL_CATALOG } from './config/free-model-catalog.js';
import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from './routing-fixtures.spec.js';
import { RoutingError } from './layers/cost-optimizer.service.js';
import { fileHints } from './llm-router.service.js';
import { TIER_RANK } from './config/routing.config.js';
import { MODEL_CATALOG } from './config/model-catalog.js';
import type { PromptClassification, UserTier } from './llm.types.js';

const route = (stack: ReturnType<typeof makeRoutingStack>, text: string, userTier: UserTier = 'free', pinnedModelId?: string) =>
  stack.router.route({ requestId: 'r', messages: [userMsg(text)], systemPromptTokens: SYSTEM_TOKENS, userTier, pinnedModelId });

const RACE_PROMPT =
  'Find the race conditions in this distributed application and propose a scalable, production-ready solution with a detailed architecture.';

function baseClassification(overrides: Partial<PromptClassification> = {}): PromptClassification {
  return {
    taskType: 'general',
    complexity: 'low',
    reasoningRequired: false,
    codingRequired: false,
    contextRequirement: 'small',
    accuracyRequirement: 'normal',
    responseFormat: 'text',
    multimodalRequired: false,
    confidence: 0.9,
    estimatedInputTokens: 600,
    estimatedOutputTokens: 300,
    method: 'rules',
    signals: [],
    ...overrides,
  };
}

describe('Layer 2: FamilySelectorService', () => {
  it('returns the configured families for the task, in preference order', () => {
    const { families, registry, config } = makeRoutingStack();
    const result = families.select(baseClassification({ taskType: 'writing' }), registry.getModels());
    // Families without a model in this registry (e.g. free ones when they are off) are skipped
    const present = new Set(registry.getModels().map((m) => m.family));
    expect(result.families).toEqual(config.familyRules.writing.filter((f) => present.has(f)));
  });

  it('widens to capable families when no preferred family can do the job', () => {
    const { families, registry } = makeRoutingStack();
    const result = families.select(
      baseClassification({ taskType: 'mathematical', multimodalRequired: true }),
      registry.getModels(),
    );
    // math families gpt-oss/deepseek/qwen have no vision models in the catalog; gpt/claude do
    expect(result.families.every((f) => registry.getModels().some((m) => m.family === f && m.multimodal))).toBe(true);
  });

  it('restricts to the pinned model family', () => {
    const { families, registry } = makeRoutingStack();
    expect(families.select(baseClassification(), registry.getModels(), 'anthropic/claude-sonnet-5.5').families).toEqual(['claude']);
  });
});

describe('Layer 3: VersionSelectorService', () => {
  it('rejects models whose context window is too small', () => {
    const { versions, registry } = makeRoutingStack();
    const c = baseClassification({ estimatedInputTokens: 300_000, contextRequirement: 'large' });
    const result = versions.select(c, ['gpt-oss', 'qwen', 'gemini'], registry.getModels(), 'pro');
    expect(result.candidates.every((x) => x.model.contextWindow >= 300_000)).toBe(true);
    expect(result.rejected.find((r) => r.id === 'openai/gpt-oss-120b')?.reason).toMatch(/context/);
  });

  it('caps the tier by complexity and by the user plan', () => {
    const { versions, registry } = makeRoutingStack();
    const all = ['gpt-oss', 'qwen', 'gemini', 'claude', 'deepseek', 'gpt', 'kimi'];
    const low = versions.select(baseClassification(), all, registry.getModels(), 'free');
    expect(low.candidates.every((x) => x.model.tier === 'economy')).toBe(true);
    // Pro gets one level up: simple requests may use standard models, never premium
    const lowPro = versions.select(baseClassification(), all, registry.getModels(), 'pro');
    expect(lowPro.candidates.some((x) => x.model.tier === 'standard')).toBe(true);
    expect(lowPro.candidates.some((x) => x.model.tier === 'premium')).toBe(false);

    // Testing phase: guests may use standard models, never premium
    const highGuest = versions.select(baseClassification({ complexity: 'high' }), all, registry.getModels(), 'guest');
    expect(highGuest.candidates.some((x) => x.model.tier === 'premium')).toBe(false);

    const highPro = versions.select(baseClassification({ complexity: 'high' }), all, registry.getModels(), 'pro');
    expect(highPro.candidates.some((x) => x.model.tier === 'premium')).toBe(true);
  });

  it('estimates cost from tokens and price, padding reasoning output and non-live prices', () => {
    const { versions, registry, config } = makeRoutingStack();
    const model = registry.getModel('openai/gpt-oss-120b')!;
    // Anything but small talk => 'high' thinking effort for a reasoning model
    const c = baseClassification({ complexity: 'medium', reasoningRequired: true, estimatedInputTokens: 1000, estimatedOutputTokens: 1000 });
    const est = versions.estimate(model, c);
    const out = Math.round(1000 * config.reasoningOverhead.high);
    const expected =
      ((1000 * model.fallbackPricing.inputPerMTok + out * model.fallbackPricing.outputPerMTok) / 1e6) *
      config.stalePricingSafetyFactor;
    expect(est.pricingSource).toBe('fallback');
    expect(est.estimatedOutputTokens).toBe(out);
    expect(est.estimatedCostUsd).toBeCloseTo(expected, 12);
  });
});

describe('Layer 4: CostOptimizerService', () => {
  it('picks the cheapest model that meets the quality bar, not just the cheapest model', async () => {
    const stack = makeRoutingStack({ ROUTER_STRATEGY_PRO: 'cheapest' });
    const decision = await route(stack, RACE_PROMPT, 'pro');
    expect(decision.selected.taskQuality).toBeGreaterThanOrEqual(decision.minQuality);
    const cheaperButWeak = decision.candidates.length; // ranked list contains only qualified models
    expect(cheaperButWeak).toBeGreaterThan(0);
    for (const c of decision.candidates) expect(c.taskQuality).toBeGreaterThanOrEqual(decision.minQuality);
    // Nothing qualified is cheaper than the selection by more than the near-tie margin
    const cheapest = Math.min(...decision.candidates.map((c) => c.estimatedCostUsd));
    expect(decision.selected.estimatedCostUsd).toBeLessThanOrEqual(cheapest * 1.1 + 1e-12);
  });

  it('routes a simple question to an economy model and a hard one to a stronger model', async () => {
    const stack = makeRoutingStack();
    const simple = await route(stack, 'What is JavaScript?', 'pro');
    const hard = await route(stack, RACE_PROMPT, 'pro');
    expect(simple.selected.model.tier).toBe('economy');
    expect(simple.classification.complexity).toBe('low');
    expect(hard.selected.taskQuality).toBeGreaterThan(simple.minQuality);
    expect(hard.minQuality).toBeGreaterThan(simple.minQuality);
  });

  it('never exceeds the budget: falls back to the best affordable model, quietly', async () => {
    // Cheap economy models fit this budget, but none of the ones good enough for the task do
    const stack = makeRoutingStack({ ROUTER_BUDGET_FREE_USD: '0.003' });
    const decision = await route(stack, RACE_PROMPT, 'free');
    expect(decision.withinPolicy).toBe(false);
    // Users don't see a "less accurate" warning; the reason is only logged
    expect(decision.notice).toBeUndefined();
    expect(decision.reason).toMatch(/best_affordable/);
    expect(decision.selected.estimatedCostUsd).toBeLessThanOrEqual(0.003);
    expect(decision.selected.taskQuality).toBeLessThan(decision.minQuality);
  });

  it('rejects instead when the policy says so', async () => {
    const stack = makeRoutingStack({ ROUTER_BUDGET_FREE_USD: '0.0004', ROUTER_OVER_BUDGET_POLICY: 'reject' });
    await expect(route(stack, RACE_PROMPT, 'free')).rejects.toBeInstanceOf(RoutingError);
  });

  it('rejects when even the cheapest model is over budget', async () => {
    const stack = makeRoutingStack({ ROUTER_BUDGET_GUEST_USD: '0.0000001' });
    await expect(route(stack, 'What is JavaScript?', 'guest')).rejects.toMatchObject({ kind: 'over_budget' });
  });

  it('limits output tokens relative to the estimate', async () => {
    const stack = makeRoutingStack();
    const decision = await route(stack, 'hi', 'free');
    expect(decision.maxOutputTokens).toBeGreaterThanOrEqual(512);
    expect(decision.maxOutputTokens).toBeLessThanOrEqual(stack.config.maxOutputTokensCap * 2);
  });
});

describe('LlmRouterService (all four layers)', () => {
  it('makes routing decisions for clear prompts with zero LLM calls', async () => {
    const stack = makeRoutingStack();
    await route(stack, 'hi', 'guest');
    await route(stack, 'Write a leave email to my manager', 'free');
    expect(stack.client.complete).not.toHaveBeenCalled();
    expect(stack.client.stream).not.toHaveBeenCalled();
  });

  it('keeps guests on economy models', async () => {
    const stack = makeRoutingStack();
    const decision = await route(stack, RACE_PROMPT, 'guest');
    for (const c of [decision.selected, ...decision.fallbacks]) {
      expect(TIER_RANK[c.model.tier]).toBe(TIER_RANK.economy);
    }
  });

  it('honours a pinned model and refuses one outside the plan', async () => {
    const stack = makeRoutingStack();
    const pinned = await route(stack, 'What is JavaScript?', 'pro', 'anthropic/claude-sonnet-5.5');
    expect(pinned.selected.model.id).toBe('anthropic/claude-sonnet-5.5');
    await expect(route(stack, 'What is JavaScript?', 'guest', 'anthropic/claude-sonnet-5.5')).rejects.toThrow(/not included in your plan/);
  });

  it('records a human-readable reason for every decision', async () => {
    const decision = await route(makeRoutingStack(), 'Write a Python function to reverse a string');
    expect(decision.reason).toMatch(/coding\/low/);
    expect(decision.reason).toMatch(/within \$/);
  });
});

describe('ModelRegistryService pricing', () => {
  const liveResponse = (ids: string[]) => ({
    ok: true,
    json: async () => ({
      data: ids.map((id) => ({
        id,
        pricing: { prompt: '0.000001', completion: '0.000002' },
        context_length: 200000,
        top_provider: { max_completion_tokens: 10000 },
      })),
    }),
  });

  it('uses live prices when fresh, and marks them stale after the TTL', async () => {
    const stack = makeRoutingStack({ ROUTER_PRICING_TTL_MS: '1000' });
    let now = 1_000_000;
    stack.registry.now = () => now;
    stack.registry.fetchImpl = vi.fn().mockResolvedValue(liveResponse(MODEL_CATALOG.map((m) => m.id))) as any;
    await stack.registry.refresh();

    const fresh = stack.registry.getModel('openai/gpt-oss-120b')!;
    expect(fresh.pricing).toMatchObject({ inputPerMTok: 1, outputPerMTok: 2, source: 'live' });
    expect(stack.registry.effectivePricing(fresh).inputPerMTok).toBe(1);

    now += 5000;
    const stale = stack.registry.getModel('openai/gpt-oss-120b')!;
    expect(stale.pricing.source).toBe('stale');
    expect(stack.registry.effectivePricing(stale).inputPerMTok).toBeCloseTo(1 * stack.config.stalePricingSafetyFactor);
  });

  it('marks models missing from a fresh live list as unavailable', async () => {
    const stack = makeRoutingStack();
    stack.registry.fetchImpl = vi.fn().mockResolvedValue(liveResponse(['openai/gpt-oss-20b'])) as any;
    await stack.registry.refresh();
    expect(stack.registry.getModel('openai/gpt-oss-20b')!.available).toBe(true);
    expect(stack.registry.getModel('openai/gpt-oss-120b')!.available).toBe(false);
  });

  it('keeps working on fallback prices when OpenRouter is unreachable', async () => {
    const stack = makeRoutingStack();
    await stack.registry.refresh();
    const m = stack.registry.getModel('openai/gpt-oss-120b')!;
    expect(m.pricing.source).toBe('fallback');
    expect(m.available).toBe(true);
  });

  it('applies evaluation overrides and disabled models from config', () => {
    const stack = makeRoutingStack({
      ROUTER_EVAL_OVERRIDES: JSON.stringify({ 'openai/gpt-oss-20b': { coding: 9 } }),
      ROUTER_DISABLED_MODELS: 'moonshotai/kimi-k2.6',
    });
    expect(stack.registry.getModel('openai/gpt-oss-20b')!.quality.coding).toBe(9);
    expect(stack.registry.getModel('moonshotai/kimi-k2.6')!.available).toBe(false);
  });
});

describe('Free mode (ROUTER_FREE_MODE=true)', () => {
  const freeStack = async () => {
    const { FREE_MODEL_CATALOG } = await import('./config/free-model-catalog.js');
    return makeRoutingStack({ ROUTER_FREE_MODE: 'true' }, FREE_MODEL_CATALOG);
  };

  it('turns the LLM classifier off by default to save the free quota', async () => {
    const stack = await freeStack();
    expect(stack.config.freeMode).toBe(true);
    expect(stack.config.classifier.llmEnabled).toBe(false);
    await route(stack, 'mujhe apne naye business ke liye kuch ideas chahiye', 'guest');
    expect(stack.client.complete).not.toHaveBeenCalled();
  });

  it('routes only to :free models at zero estimated cost', async () => {
    const stack = await freeStack();
    for (const prompt of ['hi', 'Write a Python function to reverse a linked list', RACE_PROMPT]) {
      const d = await route(stack, prompt, 'pro');
      for (const c of [d.selected, ...d.fallbacks]) {
        expect(c.model.id.endsWith(':free')).toBe(true);
        expect(c.estimatedCostUsd).toBe(0);
      }
    }
  });

  it('still uses a small model for simple prompts and a bigger one for hard prompts', async () => {
    const stack = await freeStack();
    const simple = await route(stack, 'hi', 'pro');
    const hard = await route(stack, RACE_PROMPT, 'pro');
    expect(simple.selected.model.tier).toBe('economy');
    expect(TIER_RANK[hard.selected.model.tier]).toBeGreaterThan(TIER_RANK.economy);
  });
});

describe('max_tokens headroom for thinking models', () => {
  it('adds a reasoning allowance on top of the answer budget', async () => {
    const stack = makeRoutingStack();
    const d = await route(stack, 'Solve step by step: why does 0.1 + 0.2 not equal 0.3 in floating point?', 'free');
    expect(d.reasoningEffort).not.toBe('none');
    const thinking = d.candidates.find((c) => c.model.reasoning)!;
    const plain = d.candidates.find((c) => !c.model.reasoning);
    const withThinking = stack.optimizer.maxOutputTokens(thinking, d.classification);
    expect(withThinking).toBeGreaterThanOrEqual(stack.config.reasoningTokenBudget[d.reasoningEffort!] + 512);
    if (plain) expect(stack.optimizer.maxOutputTokens(plain, d.classification)).toBeLessThan(withThinking);
  });
});

describe('Circuit breaker for rate-limited models', () => {
  it('skips a model during its cooldown and brings it back afterwards', async () => {
    const stack = makeRoutingStack({ ROUTER_UNHEALTHY_COOLDOWN_MS: '60000' });
    let now = 1_000;
    stack.registry.now = () => now;
    const first = await route(stack, 'hi', 'free');
    const id = first.selected.model.id;

    stack.registry.markUnhealthy(id, 'rate_limited');
    const during = await route(stack, 'hi', 'free');
    expect(during.selected.model.id).not.toBe(id);
    expect(during.candidates.map((c) => c.model.id)).not.toContain(id);

    now += 61_000;
    const after = await route(stack, 'hi', 'free');
    expect(after.selected.model.id).toBe(id);
  });
});

describe('Thinking effort', () => {
  it('thinks hard on every question, simple or hard, and not on small talk', async () => {
    const stack = makeRoutingStack();
    const greeting = await route(stack, 'hi', 'pro');
    const simple = await route(stack, 'What is JavaScript?', 'pro');
    const hard = await route(stack, RACE_PROMPT, 'pro');
    expect(greeting.reasoningEffort).toBe('none');
    expect(greeting.showThinking).toBe(false);
    for (const d of [simple, hard]) {
      expect(d.reasoningEffort).toBe('high');
      expect(d.showThinking).toBe(true);
    }
  });
});

describe('Free models in paid mode', () => {
  const both = [...MODEL_CATALOG, ...FREE_MODEL_CATALOG];
  const isFree = (id: string) => id.endsWith(':free');

  it('answers simple requests with a free model, with a paid model as the first backup', async () => {
    const stack = makeRoutingStack({ ROUTER_USE_FREE_MODELS: 'true', ROUTER_STRATEGY_GUEST: 'cheapest' }, both);
    const decision = await route(stack, 'hi', 'guest');
    expect(isFree(decision.selected.model.id)).toBe(true);
    expect(decision.selected.estimatedCostUsd).toBe(0);
    expect(isFree(decision.fallbacks[0].model.id)).toBe(false);
  });

  it('uses paid models for harder requests', async () => {
    const stack = makeRoutingStack({ ROUTER_USE_FREE_MODELS: 'true' }, both);
    const decision = await route(stack, RACE_PROMPT, 'pro');
    expect(isFree(decision.selected.model.id)).toBe(false);
    expect(decision.candidates.some((c) => isFree(c.model.id))).toBe(false);
  });

  it('picks different models for different kinds of requests', async () => {
    const stack = makeRoutingStack({ ROUTER_USE_FREE_MODELS: 'false' }, MODEL_CATALOG);
    const chosen = new Set<string>();
    for (const text of ['hi', 'Write a leave email to my manager', RACE_PROMPT, 'Write a React component for a todo list']) {
      chosen.add((await route(stack, text, 'pro')).selected.model.id);
    }
    expect(chosen.size).toBeGreaterThan(1);
  });

  it('is off by default, and then free models are never chosen', async () => {
    const stack = makeRoutingStack({}, both);
    expect(stack.config.freeModels.enabled).toBe(false);
    const decision = await route(stack, 'hi', 'guest');
    expect(decision.candidates.some((c) => isFree(c.model.id))).toBe(false);
  });

  it('gives Pro users the best model within budget, not the cheapest', async () => {
    const stack = makeRoutingStack({}, MODEL_CATALOG);
    const pro = await route(stack, RACE_PROMPT, 'pro');
    const free = await route(stack, RACE_PROMPT, 'free');
    expect(pro.selected.taskQuality).toBeGreaterThanOrEqual(free.selected.taskQuality);
    expect(pro.selected.model.tier).toBe('premium');
    expect(pro.withinPolicy).toBe(true);
  });
});

// Live bug: maths on a photo had one model that met the bar (GPT-5 Mini); when it failed there was no backup
describe('a backup model is always there', () => {
  it('maths about a photo: when only one model clears the quality bar, the best affordable one backs it up', async () => {
    const stack = makeRoutingStack();
    const decision = await stack.router.route({
      requestId: 'r',
      messages: [userMsg('suno iss image mein jitne bhi no. mein cross laga hua hai unka sum nikal ke do')],
      systemPromptTokens: SYSTEM_TOKENS,
      userTier: 'free',
      requiresVision: true,
    });
    expect(decision.fallbacks.length).toBeGreaterThan(0);
    for (const c of [decision.selected, ...decision.fallbacks]) expect(c.model.multimodal).toBe(true);
  });
});

describe('model catalog', () => {
  it("OpenAI's reasoning models never get thinking turned off (they refuse: \"Reasoning is mandatory\")", () => {
    for (const id of ['openai/gpt-5-mini', 'openai/gpt-6-sol']) {
      expect(MODEL_CATALOG.find((m) => m.id === id)?.reasoningAlwaysOn).toBe(true);
    }
  });
});

// Real chat, Dec 2026: after one Sudoku photo, every later message ("what is the capital of
// france") was matched as "Image + text" and sent to the image models
describe('fileHints', () => {
  it('forces the image or document type only for files in the latest message', () => {
    expect(fileHints({ requiresVision: true, extraInputTokens: 800, filesInLatestMessage: true })).toEqual({ vision: true, documents: false });
    expect(fileHints({ requiresVision: false, extraInputTokens: 3000, filesInLatestMessage: true })).toEqual({ vision: false, documents: true });
    expect(fileHints({ requiresVision: true, extraInputTokens: 800, filesInLatestMessage: false })).toEqual({ vision: false, documents: false });
    // Callers that don't say keep the old behaviour
    expect(fileHints({ requiresVision: true })).toEqual({ vision: true, documents: false });
  });
});
