// The real OpenAI SDK against a local fake server (no OpenRouter calls)
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenRouterClient, OpenRouterError } from './openrouter.client.js';
import { loadOpenRouterSettings } from './openrouter.settings.js';

describe('OpenRouterClient.stream when aborted', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    // Sends one thinking chunk, then nothing: a model that went silent
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { reasoning: 'hmm' } }] })}\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('throws "aborted" instead of ending like an empty answer (the SDK ends an aborted stream quietly)', async () => {
    const client = new OpenRouterClient(loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k', OPENROUTER_BASE_URL: baseUrl }));
    const ac = new AbortController();
    const events: string[] = [];
    let error: unknown;
    try {
      for await (const ev of client.stream({ requestId: 'r', model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, timeoutMs: 10_000, signal: ac.signal } as any)) {
        events.push(ev.type);
        // Stopped after the first chunk, as the watchdog does (a fixed timer raced the chunk under load)
        setTimeout(() => ac.abort(), 50);
      }
    } catch (err) {
      error = err;
    }
    expect(events).toEqual(['reasoning']); // never a 'done'
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).kind).toBe('aborted');
  });
});
