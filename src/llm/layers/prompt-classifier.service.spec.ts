import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from '../routing-fixtures.spec.js';

async function classify(text: string, history: { role: 'user' | 'assistant'; content: string }[] = []) {
  const { classifier, client } = makeRoutingStack();
  const result = await classifier.classify(
    { messages: [...history, userMsg(text)], systemPromptTokens: SYSTEM_TOKENS },
    'req-1',
  );
  return { result, client };
}

describe('Layer 1: PromptClassifierService', () => {
  it.each([
    ['hi', 'casual', 'low'],
    ['Hello Dude', 'casual', 'low'],
    ['hi bro!', 'casual', 'low'],
    ['namaste bhai', 'casual', 'low'],
    ['kese ho', 'casual', 'low'],
    ['hi leo kaise ho?', 'casual', 'low'],
    ['aap kaise hain', 'casual', 'low'],
    ['Write a React component for a todo list', 'coding', 'low'],
    ['Write a leave email to my manager for Friday', 'writing', 'low'],
    ['email likho manager ko leave ke liye', 'writing', 'low'],
    ['Summarize the key points of this article', 'summarization', 'low'],
    ['Solve the equation 2x + 5 = 17', 'mathematical', 'low'],
    ['TypeError: cannot read properties of undefined in my React app, please fix', 'debugging', 'low'],
  ])('classifies %j as %s / %s without an LLM call', async (text, task, complexity) => {
    const { result, client } = await classify(text);
    expect(result.taskType).toBe(task);
    expect(result.complexity).toBe(complexity);
    expect(result.method).toBe('rules');
    expect(client.complete).not.toHaveBeenCalled();
  });

  it.each(['What is JavaScript?', 'JavaScript kya hai? samjhao'])(
    'asks the decider model when the rules are only half sure (%s), keeping the rules guess if it is unavailable',
    async (text) => {
      const { result } = await classify(text);
      expect(result.taskType).toBe('general');
      expect(result.complexity).toBe('low');
      expect(result.method).not.toBe('rules');
    },
  );

  it('detects high-complexity technical analysis that needs reasoning', async () => {
    const { result, client } = await classify(
      'Find the race conditions in this distributed application and propose a scalable, production-ready solution with a detailed architecture.',
    );
    expect(result.taskType).toBe('technical_analysis');
    expect(result.complexity).toBe('high');
    expect(result.reasoningRequired).toBe(true);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('treats pasted code with an error as debugging and flags coding', async () => {
    const code = '```js\n' + 'const a = b.c;\n'.repeat(30) + '```';
    const { result } = await classify(`This crashes with an error:\n${code}`);
    expect(result.taskType).toBe('debugging');
    expect(result.codingRequired).toBe(true);
    expect(result.responseFormat).toBe('code');
  });

  it('detects JSON output and high accuracy needs', async () => {
    const { result } = await classify('Return the exact tax brackets for 2025 as JSON');
    expect(result.responseFormat).toBe('json');
    expect(result.accuracyRequirement).toBe('high');
  });

  it('estimates tokens from the whole conversation plus system prompt', async () => {
    const { result } = await classify('and now in python?', [
      userMsg('x'.repeat(3500)),
      { role: 'assistant', content: 'y'.repeat(3500) },
    ]);
    expect(result.estimatedInputTokens).toBeGreaterThan(SYSTEM_TOKENS + 2000);
  });

  it('inherits the task from context for short follow-ups instead of calling an LLM', async () => {
    const { result, client } = await classify('isko optimize karo', [
      userMsg('Write a Python function to merge two sorted lists'),
      { role: 'assistant', content: '```python\ndef merge(a, b): ...\n```' },
    ]);
    expect(result.taskType).toBe('coding');
    expect(result.method).toBe('rules+context');
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('uses the cheap LLM classifier only for ambiguous prompts, once', async () => {
    const { classifier, client, config } = makeRoutingStack();
    client.complete.mockResolvedValue({
      content: '{"task_type":"research","complexity":"medium","reasoning_required":false,"accuracy_requirement":"normal"}',
    });
    const result = await classifier.classify(
      { messages: [userMsg('mujhe apne naye business ke liye kuch ideas chahiye jo log pasand karein')], systemPromptTokens: SYSTEM_TOKENS },
      'req-2',
    );
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(client.complete.mock.calls[0][0].model).toBe(config.classifier.llmModel);
    expect(client.complete.mock.calls[0][0].maxTokens).toBeLessThanOrEqual(200);
    expect(result.method).toBe('llm');
    expect(result.taskType).toBe('research');
  });

  it('falls back to rules when the LLM classifier fails or returns garbage', async () => {
    const { classifier, client } = makeRoutingStack();
    client.complete.mockResolvedValue({ content: 'not json' });
    const result = await classifier.classify(
      { messages: [userMsg('mujhe apne naye business ke liye kuch ideas chahiye')], systemPromptTokens: SYSTEM_TOKENS },
      'req-3',
    );
    expect(result.method).toBe('fallback');
    expect(result.taskType).toBe('general');
  });

  it('never calls an LLM when the classifier model is disabled', async () => {
    const { classifier, client } = makeRoutingStack({ ROUTER_CLASSIFIER_LLM_ENABLED: 'false' });
    const result = await classifier.classify(
      { messages: [userMsg('some vague thing')], systemPromptTokens: SYSTEM_TOKENS },
      'req-4',
    );
    expect(client.complete).not.toHaveBeenCalled();
    expect(result.method).toBe('fallback');
  });

  it('shrinks the output estimate when a short answer is requested', async () => {
    const short = (await classify('Explain closures in JavaScript in one line')).result;
    const long = (await classify('Explain closures in JavaScript in detail')).result;
    expect(short.estimatedOutputTokens).toBeLessThan(long.estimatedOutputTokens);
  });
});

describe('Complexity of building a whole thing', () => {
  it('treats "a full REST API with auth, tests and docs" as a big job', async () => {
    const stack = makeRoutingStack();
    const result = stack.classifier.classifyByRules('Build a full REST API with auth, tests and docs in NestJS');
    expect(result.taskType).toBe('coding');
    expect(result.complexity).not.toBe('low');
  });

  it('keeps a small component request simple', async () => {
    const stack = makeRoutingStack();
    expect(stack.classifier.classifyByRules('Write a React component for a todo list').complexity).toBe('low');
  });
});
