import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from './routing-fixtures.spec.js';
import { GenerationError, LlmGatewayService } from './llm-gateway.service.js';
import { OpenRouterError } from './openrouter.client.js';
import { validateResponse } from './response-validator.js';
import type { RoutingDecision } from './llm.types.js';

async function setup(prompt = 'Write a Python function to reverse a string', env: Record<string, string> = {}) {
  const stack = makeRoutingStack({ ROUTER_MAX_RETRIES: '1', ROUTER_MAX_FALLBACKS: '1', ...env });
  const gateway = new LlmGatewayService(stack.config, stack.client as any, stack.registry, stack.optimizer);
  (stack.config as any).retryBackoffMs = 0;
  const decision: RoutingDecision = await stack.router.route({
    requestId: 'req',
    messages: [userMsg(prompt)],
    systemPromptTokens: SYSTEM_TOKENS,
    userTier: 'pro',
  });
  const messages = [{ role: 'user' as const, content: prompt }];
  // Routing may have used the cheap classifier; only count generation calls from here on
  stack.client.complete.mockReset();
  return { ...stack, gateway, decision, messages };
}

const ok = (content = '```python\ndef r(s): return s[::-1]\n```') => ({
  content,
  finishReason: 'stop',
  servedModel: 'x',
  usage: { inputTokens: 100, outputTokens: 50, providerCostUsd: 0.00001 },
});

async function* streamOf(...parts: string[]) {
  for (const p of parts) yield { type: 'delta' as const, content: p };
  yield { type: 'done' as const, finishReason: 'stop', servedModel: 'x', usage: { inputTokens: 10, outputTokens: 5 } };
}

async function* cutStream(...parts: string[]) {
  for (const p of parts) yield { type: 'delta' as const, content: p };
  yield { type: 'done' as const, finishReason: 'length', servedModel: 'x', usage: { inputTokens: 10, outputTokens: 5 } };
}

async function* failingStream(err: OpenRouterError, afterParts: string[] = []) {
  for (const p of afterParts) yield { type: 'delta' as const, content: p };
  throw err;
}

async function collect(gen: AsyncGenerator<any>) {
  const events: any[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

describe('LlmGatewayService.complete', () => {
  it('normal path: exactly one call, to the selected model', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockResolvedValue(ok());
    const result = await gateway.complete(decision, messages);
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(client.complete.mock.calls[0][0].model).toBe(decision.selected.model.id);
    expect(client.complete.mock.calls[0][0].maxTokens).toBe(decision.maxOutputTokens);
    expect(result.retryCount).toBe(0);
    expect(result.fallbackCount).toBe(0);
  });

  it('sends the task-based temperature / top_p, and none to reasoning models', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockResolvedValue(ok());
    const coder = { ...decision.selected, model: { ...decision.selected.model, reasoning: false, family: 'qwen' } };
    await gateway.complete({ ...decision, selected: coder, classification: { ...decision.classification, taskType: 'coding' } }, messages);
    expect(client.complete.mock.calls[0][0]).toMatchObject({ temperature: 0.2, topP: 0.1 });

    const thinker = { ...decision.selected, model: { ...decision.selected.model, reasoning: true } };
    await gateway.complete({ ...decision, selected: thinker }, messages);
    expect(client.complete.mock.calls[1][0].temperature).toBeUndefined();
    expect(client.complete.mock.calls[1][0].topP).toBeUndefined();
  });

  it('keeps estimated and actual cost separate (provider cost preferred)', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockResolvedValue(ok());
    const result = await gateway.complete(decision, messages);
    expect(result.actualCostUsd).toBe(0.00001);
    expect(result.costSource).toBe('provider');
    expect(decision.selected.estimatedCostUsd).not.toBe(result.actualCostUsd);
  });

  it('computes actual cost from usage when the provider does not report it', async () => {
    const { gateway, decision, messages, client, registry } = await setup();
    client.complete.mockResolvedValue({ ...ok(), usage: { inputTokens: 1000, outputTokens: 1000 } });
    const result = await gateway.complete(decision, messages);
    expect(result.costSource).toBe('computed');
    expect(result.actualCostUsd).toBeCloseTo(registry.computeCost(decision.selected.model, 1000, 1000), 12);
  });

  it('skips same-model retries on rate limits and moves to the next candidate', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockRejectedValueOnce(new OpenRouterError('rate_limited', '429', 429)).mockResolvedValueOnce(ok());
    const result = await gateway.complete(decision, messages);
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(client.complete.mock.calls[1][0].model).toBe(decision.fallbacks[0].model.id);
    expect(result.retryCount).toBe(0);
    expect(result.fallbackCount).toBe(1);
  });

  it('retries a transient server error once, then succeeds on the same model', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockRejectedValueOnce(new OpenRouterError('server', '503', 503)).mockResolvedValueOnce(ok());
    const result = await gateway.complete(decision, messages);
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(client.complete.mock.calls[1][0].model).toBe(decision.selected.model.id);
    expect(result.retryCount).toBe(1);
  });

  it('falls back to the next candidate when the model is unavailable (no same-model retry)', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockRejectedValueOnce(new OpenRouterError('model_unavailable', '404', 404)).mockResolvedValueOnce(ok());
    const result = await gateway.complete(decision, messages);
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(client.complete.mock.calls[1][0].model).toBe(decision.fallbacks[0].model.id);
    expect(result.fallbackCount).toBe(1);
  });

  it('bounds the total number of calls when everything keeps failing', async () => {
    const { gateway, decision, messages, client, config } = await setup();
    client.complete.mockRejectedValue(new OpenRouterError('server', '500', 500));
    await expect(gateway.complete(decision, messages)).rejects.toBeInstanceOf(GenerationError);
    const planned = [decision.selected, ...decision.fallbacks.slice(0, config.maxFallbacks)].map((c) => c.model.id);
    // The last-resort model is one more, unless it was already in the plan
    const models = planned.length + (planned.includes(config.lastResortModel) ? 0 : 1);
    const maxCalls = (1 + config.maxRetriesSameModel) * models;
    expect(client.complete).toHaveBeenCalledTimes(maxCalls);
    expect(maxCalls).toBeLessThanOrEqual(6);
  });

  it('when every planned model fails before answering, a last-resort model answers (no "couldn\'t answer")', async () => {
    const { gateway, decision, messages, client, config } = await setup();
    const planned = [decision.selected, ...decision.fallbacks.slice(0, config.maxFallbacks)];
    expect(planned.map((c) => c.model.id)).not.toContain(config.lastResortModel);
    const empty = async function* () {
      yield { type: 'done' as const, finishReason: 'stop', servedModel: 'x', usage: {} };
    };
    // An empty answer is not retried on the same model: one call per planned model
    for (let i = 0; i < planned.length; i++) client.stream.mockReturnValueOnce(empty());
    client.stream.mockReturnValueOnce(streamOf('saved by the last resort'));
    const events = await collect(gateway.stream(decision, messages));
    expect(events.at(-1).result).toMatchObject({ content: 'saved by the last resort' });
    expect(client.stream.mock.calls.at(-1)![0].model).toBe(config.lastResortModel);
  });

  it('the last resort can be switched off', async () => {
    const { gateway, decision, messages, client } = await setup(undefined, { ROUTER_LAST_RESORT_MODEL: '' });
    client.complete.mockRejectedValue(new OpenRouterError('server', '500', 500));
    await expect(gateway.complete(decision, messages)).rejects.toBeInstanceOf(GenerationError);
    expect(client.complete.mock.calls.map((c: any[]) => c[0].model)).not.toContain('google/gemini-2.5-flash-lite');
  });

  it('stops immediately on auth/billing errors', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.complete.mockRejectedValue(new OpenRouterError('auth', '402', 402));
    await expect(gateway.complete(decision, messages)).rejects.toBeInstanceOf(GenerationError);
    expect(client.complete).toHaveBeenCalledTimes(1);
  });

  it('falls back when JSON was required but the answer is not valid JSON', async () => {
    const { gateway, decision, messages, client } = await setup('List three colors as JSON');
    expect(decision.classification.responseFormat).toBe('json');
    client.complete.mockResolvedValueOnce(ok('sure! here you go')).mockResolvedValueOnce(ok('{"colors":["red"]}'));
    const result = await gateway.complete(decision, messages);
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(result.validation).toBe('passed');
    expect(client.complete.mock.calls[0][0].jsonMode).toBe(true);
  });
});

describe('LlmGatewayService.stream', () => {
  it('normal path: one stream from the selected model', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream.mockReturnValueOnce(streamOf('Hello', ' world'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(1);
    expect(events[0]).toMatchObject({ type: 'model' });
    expect(events.filter((e) => e.type === 'delta').map((e) => e.content).join('')).toBe('Hello world');
    expect(events.at(-1).result.content).toBe('Hello world');
  });

  it('falls back before the first token is sent', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream
      .mockReturnValueOnce(failingStream(new OpenRouterError('model_unavailable', 'gone', 404)))
      .mockReturnValueOnce(streamOf('ok'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    expect(events.at(-1).result.fallbackCount).toBe(1);
  });

  it('does NOT switch models after text was already streamed to the user', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream.mockReturnValueOnce(failingStream(new OpenRouterError('server', 'boom', 500), ['partial']));
    await expect(collect(gateway.stream(decision, messages))).rejects.toBeInstanceOf(GenerationError);
    expect(client.stream).toHaveBeenCalledTimes(1);
  });

  it('treats an empty stream as a failure and tries the fallback', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream.mockReturnValueOnce(streamOf()).mockReturnValueOnce(streamOf('answer'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    expect(events.at(-1).result.content).toBe('answer');
  });

  it('reports partial output when the user aborts', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream.mockReturnValueOnce(failingStream(new OpenRouterError('aborted', 'aborted'), ['half']));
    const events = await collect(gateway.stream(decision, messages));
    expect(events.at(-1).result).toMatchObject({ aborted: true, content: 'half' });
    expect(client.stream).toHaveBeenCalledTimes(1);
  });

  it('continues an answer that was cut off at max_tokens, with the same model', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream.mockReturnValueOnce(cutStream('Part one\n- ')).mockReturnValueOnce(streamOf('item two'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    const followUp = client.stream.mock.calls[1][0];
    expect(followUp.model).toBe(decision.selected.model.id);
    expect(followUp.webSearch).toBeUndefined();
    expect(followUp.messages.at(-2)).toEqual({ role: 'assistant', content: 'Part one\n- ' });
    expect(events.at(-1).result).toMatchObject({ content: 'Part one\n- item two', finishReason: 'stop', validation: 'passed' });
    expect(events.at(-1).result.usage).toMatchObject({ inputTokens: 20, outputTokens: 10 });
  });

  it('stops after maxContinuations and reports the answer as truncated', async () => {
    const { gateway, decision, messages, client } = await setup('Write a Python function to reverse a string', {
      ROUTER_MAX_CONTINUATIONS: '1',
    });
    client.stream.mockReturnValueOnce(cutStream('a')).mockReturnValueOnce(cutStream('b'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    expect(events.at(-1).result).toMatchObject({ content: 'ab', finishReason: 'length', validation: 'truncated' });
  });

  it('keeps the partial answer when the follow-up call fails', async () => {
    const { gateway, decision, messages, client } = await setup();
    client.stream
      .mockReturnValueOnce(cutStream('partial'))
      .mockReturnValueOnce(failingStream(new OpenRouterError('server', 'boom', 500)));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    expect(events.at(-1).result).toMatchObject({ content: 'partial', finishReason: 'length', aborted: false });
  });
});

describe('validateResponse', () => {
  const c = (o: any = {}) => ({ taskType: 'general', complexity: 'low', codingRequired: false, responseFormat: 'text', ...o }) as any;

  it('flags empty answers as hard failures', () => {
    expect(validateResponse('  ', 'stop', c())).toEqual({ outcome: 'empty', hardFailure: true });
  });

  it('accepts JSON inside a fenced block', () => {
    expect(validateResponse('```json\n{"a":1}\n```', 'stop', c({ responseFormat: 'json' })).outcome).toBe('passed');
  });

  it('records truncation and missing code as soft outcomes', () => {
    expect(validateResponse('text', 'length', c())).toEqual({ outcome: 'truncated', hardFailure: false });
    expect(
      validateResponse('just words', 'stop', c({ taskType: 'coding', codingRequired: true, complexity: 'medium' })),
    ).toEqual({ outcome: 'missing_code', hardFailure: false });
  });
});

describe('LlmGatewayService health reporting', () => {
  it('puts a rate-limited model into cooldown', async () => {
    const { gateway, decision, messages, client, registry } = await setup();
    const spy = vi.spyOn(registry, 'markUnhealthy');
    client.complete.mockRejectedValueOnce(new OpenRouterError('rate_limited', '429', 429)).mockResolvedValueOnce(ok());
    await gateway.complete(decision, messages);
    expect(spy).toHaveBeenCalledWith(decision.selected.model.id, 'rate_limited');
  });
});

describe('LlmGatewayService thinking + stall handling', () => {
  async function* thinkingThenAnswer() {
    yield { type: 'reasoning' as const, content: 'Let me think…' };
    yield { type: 'delta' as const, content: 'Answer' };
    yield { type: 'done' as const, finishReason: 'stop', servedModel: 'x', usage: {} };
  }

  // Never sends anything; ends only when the gateway aborts the request
  function hangingStream(params: { signal?: AbortSignal }) {
    return (async function* () {
      await new Promise((_resolve, reject) =>
        params.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
      );
      yield { type: 'delta' as const, content: 'never' };
    })();
  }

  it('forwards thinking for complex requests without counting it as answer text', async () => {
    const { gateway, decision, messages, client } = await setup(
      'Find the race conditions in this distributed application and propose a scalable solution',
    );
    expect(decision.showThinking).toBe(true);
    client.stream.mockReturnValueOnce(thinkingThenAnswer());
    const events = await collect(gateway.stream(decision, messages));
    expect(events.map((e) => e.type)).toEqual(['model', 'reasoning', 'delta', 'done']);
    expect(events.at(-1).result.content).toBe('Answer');
  });

  it('abandons a model that stays silent and falls back to the next one', async () => {
    const { gateway, decision, messages, client, config, registry } = await setup();
    (config as any).streamIdleTimeoutMs = 30;
    const cooldown = vi.spyOn(registry, 'markUnhealthy');
    client.stream.mockImplementationOnce(hangingStream).mockReturnValueOnce(streamOf('fast answer'));
    const events = await collect(gateway.stream(decision, messages));
    expect(client.stream).toHaveBeenCalledTimes(2);
    expect(client.stream.mock.calls[1][0].model).toBe(decision.fallbacks[0].model.id);
    expect(events.at(-1).result).toMatchObject({ content: 'fast answer', fallbackCount: 1, aborted: false });
    expect(cooldown).toHaveBeenCalledWith(decision.selected.model.id, 'stalled');
  });

  it('still treats a real user abort as an abort, not a stall', async () => {
    const { gateway, decision, messages, client } = await setup();
    const user = new AbortController();
    client.stream.mockImplementationOnce(hangingStream);
    setTimeout(() => user.abort(), 10);
    const events = await collect(gateway.stream(decision, messages, { signal: user.signal }));
    expect(events.at(-1).result.aborted).toBe(true);
    expect(client.stream).toHaveBeenCalledTimes(1);
  });

  // Sends its first token only after `ms` (a model thinking silently), then answers
  function slowStart(ms: number) {
    return (params: { signal?: AbortSignal }) =>
      (async function* () {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          params.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
        yield { type: 'delta' as const, content: 'x = 42' };
        yield { type: 'done' as const, finishReason: 'stop', servedModel: 'x', usage: { inputTokens: 10, outputTokens: 5 } };
      })();
  }

  it('gives a model that thinks first longer for its first token (maths answers were cut off at 25 s, Dec 2026)', async () => {
    const { gateway, decision, messages, client, config } = await setup();
    (config as any).streamIdleTimeoutMs = 30;
    (config as any).reasoningFirstTokenTimeoutMs = 500;
    const thinking = { ...decision, selected: { ...decision.selected, model: { ...decision.selected.model, reasoning: true } }, reasoningEffort: 'high' as const };
    client.stream.mockImplementationOnce(slowStart(120));
    const events = await collect(gateway.stream(thinking, messages));
    expect(client.stream).toHaveBeenCalledTimes(1);
    expect(events.at(-1).result).toMatchObject({ content: 'x = 42', fallbackCount: 0 });
  });

  it('a model that does not think keeps the short wait', async () => {
    const { gateway, decision, messages, client, config } = await setup();
    (config as any).streamIdleTimeoutMs = 30;
    (config as any).reasoningFirstTokenTimeoutMs = 500;
    const plain = { ...decision, selected: { ...decision.selected, model: { ...decision.selected.model, reasoning: false } } };
    client.stream.mockImplementationOnce(slowStart(120)).mockReturnValueOnce(streamOf('backup answer'));
    const events = await collect(gateway.stream(plain, messages));
    expect(events.at(-1).result).toMatchObject({ content: 'backup answer', fallbackCount: 1 });
  });
});

describe('Thinking only for complex requests', () => {
  async function* thinkingThenAnswer() {
    yield { type: 'reasoning' as const, content: 'hmm' };
    yield { type: 'delta' as const, content: 'Hello!' };
    yield { type: 'done' as const, finishReason: 'stop', servedModel: 'x', usage: {} };
  }

  it('hides thinking for a simple question and asks the model not to think', async () => {
    const { gateway, decision, messages, client } = await setup('What is JavaScript?');
    expect(decision.showThinking).toBe(false);
    expect(decision.reasoningEffort).toBe('none');
    client.stream.mockReturnValueOnce(thinkingThenAnswer());
    const events = await collect(gateway.stream(decision, messages));
    expect(events.map((e) => e.type)).toEqual(['model', 'delta', 'done']);
  });

  it('sends the lowest effort to models whose thinking cannot be disabled', async () => {
    const { gateway, decision, messages, client } = await setup('What is JavaScript?');
    client.stream.mockReturnValueOnce(thinkingThenAnswer());
    await collect(gateway.stream(decision, messages));
    const sent = client.stream.mock.calls[0][0];
    const model = decision.selected.model;
    // Always-on thinkers get the lowest effort; optional ones (Claude) get no setting at all
    expect(sent.reasoningEffort).toBe(model.reasoning ? (model.reasoningAlwaysOn ? 'low' : model.reasoningOptional ? undefined : 'none') : undefined);
  });
});
