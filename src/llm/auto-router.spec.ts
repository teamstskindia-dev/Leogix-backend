import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from './routing-fixtures.spec.js';
import { LlmGatewayService } from './llm-gateway.service.js';
import { OpenRouterClient } from './openrouter.client.js';
import { loadOpenRouterSettings } from './openrouter.settings.js';
import { answeredBy } from './usage-tracker.service.js';
import { loadRoutingConfig } from './config/routing.config.js';
import type { UserTier } from './llm.types.js';

const AUTO = { ROUTER_ENGINE: 'openrouter-auto' };
// The keyword rules rate these as low and high complexity (no classifier model in tests)
const SIMPLE = 'what is a mutual fund';
const HARD = 'Design a scalable production-ready microservices architecture for a payments platform with detailed trade-offs';
const HARD_CODE = 'Build a full stack todo app with auth, database and tests';

async function route(prompt: string, userTier: UserTier = 'free', env: Record<string, string> = {}, extra = {}) {
  const stack = makeRoutingStack({ ...AUTO, ...env });
  const decision = await stack.router.route({
    requestId: 'req',
    messages: [userMsg(prompt)],
    systemPromptTokens: SYSTEM_TOKENS,
    userTier,
    sessionId: 'chat-1',
    ...extra,
  });
  return { ...stack, decision };
}

describe('Hybrid routing: Leo’s layers for simple requests, Auto Router for harder ones', () => {
  it('is on by default; ROUTER_ENGINE=leo or free mode turns the Auto Router off', () => {
    expect(loadRoutingConfig({}).autoRouter).toMatchObject({ enabled: true, minComplexity: 'medium' });
    expect(loadRoutingConfig({ ROUTER_ENGINE: 'leo' }).autoRouter.enabled).toBe(false);
    expect(loadRoutingConfig({ ROUTER_FREE_MODE: 'true' }).autoRouter.enabled).toBe(false);
  });

  it('simple requests and greetings use Leo’s cheapest good model; only greetings skip thinking', async () => {
    for (const prompt of ['hello', 'hi bhai', 'thanks', SIMPLE]) {
      const { decision } = await route(prompt);
      expect(decision.classification.complexity).toBe('low');
      expect(decision.selected.model.id).not.toBe('openrouter/auto');
      expect(decision.reasoningEffort).toBe(decision.classification.taskType === 'casual' ? 'none' : 'high');
    }
  });

  it('harder requests go to the Auto Router, with Leo’s own pick as the fallback', async () => {
    const { decision } = await route(HARD);
    expect(decision.classification.complexity).toBe('high');
    expect(decision.selected.model.id).toBe('openrouter/auto');
    expect(decision.fallbacks[0].model.id).not.toBe('openrouter/auto');
    expect(decision.sessionId).toBe('chat-1');
    expect(decision.reason).toContain('openrouter/auto');
  });

  it('ROUTER_AUTO_MIN_COMPLEXITY=low sends everything to the Auto Router; high only the hardest', async () => {
    expect((await route('hello', 'free', { ROUTER_AUTO_MIN_COMPLEXITY: 'low' })).decision.selected.model.id).toBe('openrouter/auto');
    expect((await route(HARD, 'free', { ROUTER_AUTO_MIN_COMPLEXITY: 'high' })).decision.selected.model.id).toBe('openrouter/auto');
  });

  it('picks the band by plan and difficulty: stronger bands only for hard requests', async () => {
    const all = { ROUTER_AUTO_MIN_COMPLEXITY: 'low' };
    const band = async (prompt: string, tier: UserTier) => (await route(prompt, tier, all)).decision.selected.model.autoRouter?.costTier;
    expect(await band(SIMPLE, 'guest')).toBe('medium');
    expect(await band(SIMPLE, 'free')).toBe('medium');
    expect(await band(HARD, 'free')).toBe('high');
    // Pro's everyday questions no longer reach the premium band; complex ones still get the best
    expect(await band(SIMPLE, 'pro')).toBe('medium');
    expect(await band(HARD, 'pro')).toBe('max');
  });

  it('caps the price per plan and asks for the fastest server', async () => {
    expect((await route(HARD, 'free')).decision.selected.model.providerPreferences).toEqual({ sort: 'latency', max_price: { completion: 10 } });
    expect((await route(HARD, 'pro')).decision.selected.model.providerPreferences?.max_price).toEqual({ completion: 25 });
  });

  it('respects env overrides for bands, cap and allow / deny lists', async () => {
    const { decision } = await route(HARD, 'guest', {
      ROUTER_AUTO_COST_TIER_GUEST_COMPLEX: 'low',
      ROUTER_AUTO_MAX_OUTPUT_PRICE_GUEST: '0',
      ROUTER_AUTO_ALLOWED_MODELS: 'anthropic/*, google/*',
      ROUTER_AUTO_EXCLUDED_MODELS: 'google/gemini-2.5-flash-lite',
    });
    expect(decision.selected.model.autoRouter).toEqual({
      costTier: 'low',
      allowedModels: ['anthropic/*', 'google/*'],
      excludedModels: ['google/gemini-2.5-flash-lite'],
    });
    expect(decision.selected.model.providerPreferences).toEqual({ sort: 'latency' });
  });

  it('messages with images or PDFs use Leo’s layers, which only pick models that can read them', async () => {
    const image = (await route(HARD, 'free', {}, { requiresVision: true, extraInputTokens: 1000 })).decision;
    expect(image.selected.model.id).not.toBe('openrouter/auto');
    expect(image.selected.model.multimodal).toBe(true);
    const pdf = (await route(HARD, 'free', {}, { extraInputTokens: 5000 })).decision;
    expect(pdf.selected.model.id).not.toBe('openrouter/auto');
  });

  it('a model the user pinned is used directly, without the Auto Router', async () => {
    const { decision } = await route(HARD, 'pro', {}, { pinnedModelId: 'anthropic/claude-haiku-5.5' });
    expect(decision.selected.model.id).toBe('anthropic/claude-haiku-5.5');
  });

  it('steps aside for a minute after it failed', async () => {
    const stack = makeRoutingStack(AUTO);
    stack.registry.markUnhealthy('openrouter/auto', 'server');
    const decision = await stack.router.route({ requestId: 'r', messages: [userMsg(HARD)], systemPromptTokens: SYSTEM_TOKENS, userTier: 'pro' });
    expect(decision.selected.model.id).not.toBe('openrouter/auto');
  });

  it('still answers when Leo’s own layers find no model within budget', async () => {
    const { decision } = await route(HARD, 'guest', { ROUTER_BUDGET_GUEST_USD: '0.0000001' });
    expect(decision.selected.model.id).toBe('openrouter/auto');
    expect(decision.fallbacks).toEqual([]);
  });

  it('sends the auto-router plugin, session id, provider preferences and sampling to OpenRouter', async () => {
    const { decision, config, registry, optimizer } = await route(HARD_CODE);
    const client = new OpenRouterClient(loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }));
    const create = vi.fn().mockResolvedValue({ model: 'anthropic/claude-sonnet-5.5', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0004 } });
    (client as any).client = { chat: { completions: { create } } };
    const gateway = new LlmGatewayService(config, client, registry, optimizer);

    const result = await gateway.complete(decision, [{ role: 'user', content: HARD_CODE }]);
    const body = create.mock.calls[0][0];

    expect(body.model).toBe('openrouter/auto');
    const plugin = body.plugins.find((p: any) => p.id === 'auto-router');
    expect(plugin.cost_tier).toBe('high');
    // Only catalog models: never one Leo has no quality scores or pricing rules for
    expect(plugin.allowed_models).toContain('anthropic/claude-haiku-5.5');
    expect(plugin.allowed_models).toContain('openai/gpt-oss-120b');
    expect(plugin.allowed_models).not.toContain('google/gemini-4-hydrogen');
    expect(body.session_id).toBe('chat-1');
    expect(body.provider).toEqual({ sort: 'latency', max_price: { completion: 10 } });
    expect(body).toMatchObject({ temperature: 0.2, top_p: 0.1 });
    // Tracking and history record the model OpenRouter picked, at the price it reported
    expect(answeredBy(result)).toBe('anthropic/claude-sonnet-5.5');
    expect(result).toMatchObject({ actualCostUsd: 0.0004, costSource: 'provider' });
  });

  it('gpt-oss asks for the fastest server within its list price, never pinning Groq (3x the price)', async () => {
    const { decision, config, registry, optimizer } = await route('hi', 'free', {}, { pinnedModelId: 'openai/gpt-oss-120b' });
    expect(decision.selected.model.id).toBe('openai/gpt-oss-120b');
    const client = new OpenRouterClient(loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }));
    const create = vi.fn().mockResolvedValue({ model: 'openai/gpt-oss-120b', choices: [{ message: { content: 'Hi!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000002 } });
    (client as any).client = { chat: { completions: { create } } };
    const gateway = new LlmGatewayService(config, client, registry, optimizer);

    await gateway.complete(decision, [{ role: 'user', content: 'hi' }]);

    expect(create.mock.calls[0][0].provider).toEqual({ sort: 'throughput', max_price: { prompt: 0.1, completion: 0.4 }, allow_fallbacks: true });
    // The cap never sits below the price the router compares (live list price, else the fallback)
    const model = registry.getModels().find((m) => m.id === 'openai/gpt-oss-120b')!;
    expect(model.providerPreferences?.max_price?.prompt).toBeGreaterThanOrEqual(model.pricing.inputPerMTok);
    expect(model.providerPreferences?.max_price?.completion).toBeGreaterThanOrEqual(model.pricing.outputPerMTok);
  });

  it('on-demand web search: the model gets the search tool, capped at one search, and the count is reported', async () => {
    const { decision, config, registry, optimizer } = await route(HARD_CODE);
    const client = new OpenRouterClient(loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }));
    const create = vi.fn().mockResolvedValue({ model: 'x/y', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.008, server_tool_use_details: { web_search_requests: 1, tool_calls_executed: 1 } } });
    (client as any).client = { chat: { completions: { create } } };
    const result = await new LlmGatewayService(config, client, registry, optimizer).complete({ ...decision, webSearchOnDemand: true }, [{ role: 'user', content: 'x' }]);
    const body = create.mock.calls[0][0];
    expect(body.tools).toEqual([expect.objectContaining({ type: 'openrouter:web_search', parameters: expect.objectContaining({ max_uses: 1 }) })]);
    expect(body.max_tool_calls).toBe(1);
    expect(body.plugins).not.toContainEqual(expect.objectContaining({ id: 'web' }));
    expect(result.usage.webSearches).toBe(1);
  });

  it('never guesses a cost for the Auto Router when the provider reports none', async () => {
    const { decision, config, registry, optimizer, client } = await route(HARD);
    client.complete.mockResolvedValue({ content: 'Plan…', finishReason: 'stop', servedModel: 'google/gemini-3.8-flash', usage: { inputTokens: 5, outputTokens: 3 } });
    const result = await new LlmGatewayService(config, client as any, registry, optimizer).complete(decision, [{ role: 'user', content: HARD }]);
    expect(result).toMatchObject({ costSource: 'unknown', actualCostUsd: undefined });
  });
});

describe('When the "Thinking" block is shown', () => {
  const decide = async (prompt: string) =>
    (await makeRoutingStack().router.route({ requestId: 'r', messages: [userMsg(prompt)], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free' }));

  it('greetings only show the typing indicator; every question, even a simple one, shows its thinking', async () => {
    expect((await decide('hello')).showThinking).toBe(false);
    for (const prompt of ['what is 25 * 4', 'what is a mutual fund']) {
      const d = await decide(prompt);
      expect(d.classification.complexity).toBe('low');
      expect(d.showThinking).toBe(true);
    }
  });

  it('Claude gets no reasoning setting for simple questions (an explicit "off" made it write notes into replies)', async () => {
    const stack = makeRoutingStack();
    const decision = await stack.router.route({ requestId: 'r', messages: [userMsg('hello')], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free', pinnedModelId: 'anthropic/claude-haiku-5.5' });
    expect(decision.reasoningEffort).toBe('none');
    stack.client.stream.mockImplementation(async function* () {
      yield { type: 'delta', content: 'Hi Asha!' };
      yield { type: 'done', finishReason: 'stop', servedModel: 'x', usage: {} };
    });
    const gateway = new LlmGatewayService(stack.config, stack.client as any, stack.registry, stack.optimizer);
    for await (const _ of gateway.stream(decision, [{ role: 'user', content: 'hello' }])) void _;
    expect(stack.client.stream.mock.calls[0][0].reasoningEffort).toBeUndefined();
  });

  it('harder questions show the model thinking', async () => {
    const d = await decide(HARD);
    expect(d.classification.complexity).toBe('high');
    expect(d.showThinking).toBe(true);
    expect(d.reasoningEffort).toBe('high');
  });
});
