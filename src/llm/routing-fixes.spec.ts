// Regression tests for the Sudoku chat that went wrong (Dec 2026) and for small talk that went to
// a pricier model than needed. No model is called: the OpenRouter client is a mock.
import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from './routing-fixtures.spec.js';
import { LlmGatewayService, REPETITION } from './llm-gateway.service.js';
import { LlmRouterService } from './llm-router.service.js';
import { accuracyRaisesBar } from './config/routing.config.js';
import type { PromptTypeMatch, RouteRequest } from './llm.types.js';
import type { PromptTypeService } from './prompt-types/prompt-type.service.js';

const GRID = `now solve this
. . . | . 7 . | . . .
. . 1 | 4 2 8 | 7 . .
. . 7 | . . . | 6 . .
------+-------+------
. . . | . 3 . | . . .
. 3 . | . . . | . 1 .
7 9 . | . . . | . 8 4
------+-------+------
. . . | . 4 . | . . .
. . . | . 8 . | . . .
8 2 6 | 1 5 9 | 4 7 3`;

const leo = (content: string) => ({ role: 'assistant' as const, content });

describe('a confirmation carries on the previous request', () => {
  const classify = async (text: string, history: { role: 'user' | 'assistant'; content: string }[]) => {
    const { classifier, client } = makeRoutingStack();
    const result = await classifier.classify({ messages: [...history, userMsg(text)], systemPromptTokens: SYSTEM_TOKENS }, 'r');
    return { result, client };
  };

  it.each(['yes', 'Yes', 'haan', 'ok', 'yes please', 'haan kar do', 'go ahead'])(
    '"%s" after "Should I proceed?" keeps the Sudoku a puzzle, without an LLM call',
    async (text) => {
      const { result, client } = await classify(text, [userMsg(GRID), leo('Just to confirm the grid. Should I proceed?')]);
      expect(result.taskType).toBe('logical');
      expect(result.complexity).not.toBe('low');
      expect(result.method).toBe('rules+context');
      expect(client.complete).not.toHaveBeenCalled();
    },
  );

  it('"ok do it" continues the request even when Leo asked nothing', async () => {
    const { result } = await classify('ok do it', [userMsg('Solve the equation 2x + 5 = 17'), leo('Here is how to start.')]);
    expect(result.taskType).toBe('mathematical');
  });

  it('a plain "ok" after small talk stays small talk', async () => {
    const { result } = await classify('ok', [userMsg('hi'), leo('Hello! How are you?')]);
    expect(result.taskType).toBe('casual');
  });

  it('a pasted Sudoku grid is a puzzle of at least medium complexity', async () => {
    const { result } = await classify(GRID, []);
    expect(result.taskType).toBe('logical');
    expect(result.complexity).not.toBe('low');
    expect(result.reasoningRequired).toBe(true);
  });

  it('gives the decider model the earlier turns', async () => {
    const { classifier, client } = makeRoutingStack();
    client.complete.mockResolvedValue({ content: '{"task_type":"writing","complexity":"low"}' });
    await classifier.classify(
      { messages: [userMsg('mujhe ek cheez chahiye thi'), leo('Batao, kya chahiye?'), userMsg('wo jo pehle bola tha na wahi')], systemPromptTokens: SYSTEM_TOKENS },
      'r',
    );
    const sent = client.complete.mock.calls[0][0].messages[1].content as string;
    expect(sent).toContain('User: mujhe ek cheez chahiye thi');
    expect(sent).toContain('Assistant: Batao, kya chahiye?');
    expect(sent).toContain('LAST message to classify:\nwo jo pehle bola tha na wahi');
  });
});

describe('a confirmation of a request the rules cannot read', () => {
  // Dec 2026: "ya sure" in a long planning chat went to a casual model; the decider read the "yes"
  it('the decider model reads the request that was confirmed, not the "yes"', async () => {
    const { classifier, client } = makeRoutingStack();
    client.complete.mockResolvedValue({ content: '{"task_type":"writing","complexity":"medium"}' });
    const result = await classifier.classify(
      { messages: [userMsg('mujhe ek cheez chahiye thi'), leo('Batao, kya chahiye? Shuru karun?'), userMsg('yes')], systemPromptTokens: SYSTEM_TOKENS },
      'r',
    );
    const sent = client.complete.mock.calls[0][0].messages[1].content as string;
    expect(sent).toContain('mujhe ek cheez chahiye thi');
    expect(sent).not.toMatch(/LAST message to classify:\s*yes/);
    expect(result).toMatchObject({ taskType: 'writing', complexity: 'medium', method: 'llm' });
    expect(result.signals).toContain('confirms-previous-request');
  });

  it('a request the decider calls small talk leaves the "yes" to the normal rules', async () => {
    const { classifier, client } = makeRoutingStack();
    client.complete.mockResolvedValue({ content: '{"task_type":"casual","complexity":"low"}' });
    const result = await classifier.classify(
      { messages: [userMsg('mujhe ek cheez chahiye thi'), leo('Batao, kya chahiye?'), userMsg('yes')], systemPromptTokens: SYSTEM_TOKENS },
      'r',
    );
    expect(result.signals).not.toContain('confirms-previous-request');
  });
});

describe('high accuracy raises the quality bar, except for everyday research', () => {
  it.each([
    [{ accuracyRequirement: 'high', taskType: 'coding', complexity: 'medium' }, true],
    [{ accuracyRequirement: 'high', taskType: 'research', complexity: 'high' }, true],
    // Search answers: the results carry the facts (Claude Sonnet cost ~10x Claude Haiku per answer, Dec 2026)
    [{ accuracyRequirement: 'high', taskType: 'research', complexity: 'medium' }, false],
    [{ accuracyRequirement: 'normal', taskType: 'coding', complexity: 'high' }, false],
  ] as const)('%o → %s', (c, expected) => {
    expect(accuracyRaisesBar(c)).toBe(expected);
  });
});

describe('web search', () => {
  it('reads 5 results per search by default (was 8: each one is input tokens), still set by ROUTER_WEB_SEARCH_RESULTS', () => {
    expect(makeRoutingStack().config.webSearch.maxResults).toBe(5);
    expect(makeRoutingStack({ ROUTER_WEB_SEARCH_RESULTS: '8' }).config.webSearch.maxResults).toBe(8);
  });
});

describe('small talk and simple questions use the cheapest good model', () => {
  const route = (text: string, userTier: RouteRequest['userTier']) =>
    makeRoutingStack().router.route({ requestId: 'r', messages: [userMsg(text)], systemPromptTokens: SYSTEM_TOKENS, userTier });

  it.each(['guest', 'free', 'pro'] as const)('"hi" on the %s plan does not go to Claude Haiku', async (tier) => {
    const decision = await route('hi', tier);
    expect(decision.classification.taskType).toBe('casual');
    expect(decision.selected.model.id).toBe('openai/gpt-oss-120b');
    expect(decision.selected.model.id).not.toBe('anthropic/claude-haiku-5.5');
  });

  it('picks the cheapest of the models that meet the quality bar', async () => {
    const decision = await route('hello bhai', 'pro');
    const others = decision.candidates.filter((c) => c !== decision.selected);
    for (const c of others) expect(c.estimatedCostUsd).toBeGreaterThanOrEqual(decision.selected.estimatedCostUsd);
  });

  it('keeps the plan strategy for harder requests', async () => {
    const decision = await route('Find the race conditions in this distributed application and propose a scalable, production-ready solution with a detailed architecture.', 'pro');
    expect(decision.selected.model.tier).not.toBe('economy');
  });
});

describe('prompt types: short replies and weak models', () => {
  const MATH: PromptTypeMatch = {
    types: [{ id: 38, family: 'Task type', name: 'Math / logic', similarity: 0.6 }],
    models: [
      { modelId: 'google/gemini-2.5-flash-lite', percent: 50, inputPerMTok: 0.1, outputPerMTok: 0.4 },
      { modelId: 'openai/gpt-oss-120b', percent: 30, inputPerMTok: 0.04, outputPerMTok: 0.2 },
      { modelId: 'deepseek/deepseek-v3.2', percent: 20, inputPerMTok: 0.26, outputPerMTok: 0.38 },
    ],
  };

  function stack(match: PromptTypeMatch) {
    const s = makeRoutingStack();
    const promptTypes = { match: vi.fn().mockResolvedValue(match) };
    const router = new LlmRouterService(s.registry, s.classifier, s.families, s.versions, s.optimizer, s.config, promptTypes as unknown as PromptTypeService);
    return { router, promptTypes };
  }

  it('matches a short reply together with the request it continues', async () => {
    const { router, promptTypes } = stack(MATH);
    await router.route({ requestId: 'r', messages: [userMsg(GRID), leo('Should I proceed?'), userMsg('yes')], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free' });
    const matched = promptTypes.match.mock.calls[0][0] as string;
    expect(matched.startsWith('now solve this')).toBe(true);
    expect(matched.endsWith('\nyes')).toBe(true);
  });

  it('never answers or backs up with a model that is weak at the task', async () => {
    const { router } = stack(MATH);
    const decision = await router.route({ requestId: 'r', messages: [userMsg('Solve the equation 2x + 5 = 17')], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free' });
    const used = [decision.selected, ...decision.fallbacks].map((c) => c.model.id);
    expect(used).not.toContain('google/gemini-2.5-flash-lite');
    expect(decision.selected.model.id).toBe('openai/gpt-oss-120b');
  });
});

describe('a reply that starts looping is stopped', () => {
  const A = 'I am very sorry, but I am still unable to solve this Sudoku puzzle correctly. I am experiencing persistent errors in my solving logic.';
  const B = 'I am deeply sorry for the repeated failures. I am unable to solve this Sudoku puzzle correctly and provide a step-by-step explanation.';

  async function setup() {
    const s = makeRoutingStack();
    const gateway = new LlmGatewayService(s.config, s.client as any, s.registry, s.optimizer);
    const decision = await s.router.route({ requestId: 'r', messages: [userMsg('hi')], systemPromptTokens: SYSTEM_TOKENS, userTier: 'free' });
    return { ...s, gateway, decision };
  }

  it('while streaming: stops reading the model and reports the reply as repetitive', async () => {
    const { gateway, decision, client } = await setup();
    let sent = 0;
    async function* looping() {
      for (let i = 0; i < 200; i++) {
        sent++;
        yield { type: 'delta' as const, content: `${i % 2 ? B : A}\n\n` };
      }
      yield { type: 'done' as const, finishReason: 'length', servedModel: 'x', usage: {} };
    }
    client.stream.mockReturnValueOnce(looping());
    const events: any[] = [];
    for await (const e of gateway.stream(decision, [{ role: 'user', content: 'yes' }])) events.push(e);
    const done = events.at(-1).result;
    expect(done.finishReason).toBe(REPETITION);
    expect(done.validation).toBe('repetitive');
    expect(sent).toBeLessThan(5);
    // No "continue" call for a looping reply
    expect(client.stream).toHaveBeenCalledTimes(1);
    expect(done.actualCostUsd).toBeGreaterThan(0);
  });

  it('without streaming: cuts the reply where the loop starts', async () => {
    const { gateway, decision, client } = await setup();
    client.complete.mockResolvedValueOnce({ content: `Answer.\n\n${A}\n\n${B}\n\n${A}\n\n${B}`, finishReason: 'stop', servedModel: 'x', usage: {} });
    const result = await gateway.complete(decision, [{ role: 'user', content: 'yes' }]);
    expect(result.content).toBe(`Answer.\n\n${A}\n\n${B}`);
    expect(result.finishReason).toBe(REPETITION);
  });
});
