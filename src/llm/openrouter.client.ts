import { Inject, Injectable, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from './openrouter.settings.js';
import type { AutoRouterSettings, ProviderErrorKind, ProviderPreferences, ReasoningEffort, UsageRecord, WebSource } from './llm.types.js';


export type ContentPart =
  // cache_control: a prompt-cache breakpoint after this text (Anthropic; removed for other models)
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
  // Base64 audio (voice typing): OpenRouter accepts wav, mp3, ogg, flac, m4a...
  | { type: 'input_audio'; input_audio: { data: string; format: string } }
  // Uploaded image, as a base64 data URL (only sent to vision-capable models)
  | { type: 'image_url'; image_url: { url: string } }
  // Uploaded PDF, as a base64 data URL; OpenRouter's file-parser plugin turns it into text
  | { type: 'file'; file: { filename: string; file_data: string } };

export const hasFileParts = (messages: ChatMessageParam[]) =>
  messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'file'));

/** Models that take cache_control breakpoints (others cache a repeated prefix by themselves). */
export const takesCacheBreakpoints = (model: string) => model.startsWith('anthropic/');

/**
 * The messages without cache breakpoints, text-only content back to plain text: exactly what every
 * other model got before breakpoints existed.
 */
export function withoutCacheBreakpoints(messages: ChatMessageParam[]): ChatMessageParam[] {
  return messages.map((m) => {
    if (typeof m.content === 'string' || !m.content.some((p) => p.type === 'text' && p.cache_control)) return m;
    const parts = m.content.map((p) => (p.type === 'text' && p.cache_control ? { type: 'text' as const, text: p.text } : p));
    return {
      ...m,
      content: parts.every((p) => p.type === 'text') ? parts.map((p) => (p as { text: string }).text).join('\n\n') : parts,
    };
  });
}

export interface ChatMessageParam {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface ChatParams {
  requestId: string;
  model: string;
  messages: ChatMessageParam[];
  maxTokens: number;
  temperature?: number;
  topP?: number;
  reasoningEffort?: ReasoningEffort;
  jsonMode?: boolean;
  providerPreferences?: ProviderPreferences;
  // With model `openrouter/auto`: the band of models it may pick from, and allow/deny lists
  autoRouter?: AutoRouterSettings;
  // Keeps one chat on the same model and server (Auto Router stickiness, prompt caching)
  sessionId?: string;
  // Give the model fresh results from the web before it answers (OpenRouter web plugin)
  webSearch?: { style: 'auto' | 'tool' | 'plugin'; engine: string; mode?: string; maxResults: number; maxSearches: number };
  // Set when the messages carry a PDF: how OpenRouter reads it (pdf-text = free, mistral-ocr = scans, native)
  pdfEngine?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ChatResult {
  content: string;
  finishReason: string | null;
  servedModel: string;
  usage: UsageRecord;
}

export type StreamEvent =
  | { type: 'delta'; content: string }
  // Model's thinking, streamed so the UI can show a live "Thinking" block (never stored)
  | { type: 'reasoning'; content: string }
  // Web pages the answer is based on (when web search was used)
  | { type: 'sources'; sources: WebSource[] }
  | { type: 'done'; finishReason: string | null; servedModel: string; usage: UsageRecord };

export class OpenRouterError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  /**
   * Worth retrying on the SAME model. Rate limits are not: the provider/model is saturated,
   * so the gateway moves straight to the next candidate instead of waiting.
   */
  get transient() {
    return this.kind === 'server' || this.kind === 'timeout';
  }
}

/**
 * The only place in the app that talks to an LLM. Everything goes through OpenRouter's
 * OpenAI-compatible API; retries are disabled here because the router controls them.
 */
@Injectable()
export class OpenRouterClient {
  private readonly logger = new Logger(OpenRouterClient.name);
  private client: OpenAI | null = null;

  constructor(@Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings) {
    if (settings.apiKey) {
      this.client = new OpenAI({
        apiKey: settings.apiKey,
        baseURL: settings.baseUrl,
        maxRetries: 0,
        defaultHeaders: {
          'X-Title': settings.appName,
          ...(settings.appUrl ? { 'HTTP-Referer': settings.appUrl } : {}),
        },
      });
    } else {
      this.logger.warn('OPENROUTER_API_KEY is not set: AI chat is disabled');
    }
  }

  isConfigured() {
    return !!this.client;
  }

  private getClient(): OpenAI {
    if (!this.client) throw new OpenRouterError('auth', 'AI service is not configured');
    return this.client;
  }

  /** Embeddings (OpenRouter's /embeddings), one vector per input, in the order given. */
  async embed(params: { requestId: string; model: string; input: string[]; timeoutMs: number }): Promise<number[][]> {
    if (!params.input.length) return [];
    const res = await this.getClient().embeddings.create(
      // Floats as-is: without this the SDK asks for base64, which not every provider returns
      { model: params.model, input: params.input, encoding_format: 'float' },
      { timeout: params.timeoutMs, headers: { 'X-Request-Id': params.requestId } },
    );
    const data = [...(res.data ?? [])].sort((a, b) => a.index - b.index);
    if (data.length !== params.input.length) {
      throw new OpenRouterError('server', `Expected ${params.input.length} embeddings, got ${data.length}`);
    }
    return data.map((d) => d.embedding as number[]);
  }

  private buildBody(params: ChatParams, stream: boolean) {
    const plugins: Record<string, unknown>[] = [];
    if (params.autoRouter) {
      plugins.push({
        id: 'auto-router',
        cost_tier: params.autoRouter.costTier,
        ...(params.autoRouter.allowedModels.length ? { allowed_models: params.autoRouter.allowedModels } : {}),
        ...(params.autoRouter.excludedModels.length ? { excluded_models: params.autoRouter.excludedModels } : {}),
      });
    }
    if (params.webSearch && params.webSearch.style !== 'tool') {
      plugins.push({
        id: 'web',
        engine: params.webSearch.engine,
        ...(params.webSearch.mode ? { mode: params.webSearch.mode } : {}),
        max_results: params.webSearch.maxResults,
      });
    }
    if (params.pdfEngine) plugins.push({ id: 'file-parser', pdf: { engine: params.pdfEngine } });

    // OpenRouter-specific fields (provider, reasoning, usage) are passed through as-is
    return {
      model: params.model,
      messages: takesCacheBreakpoints(params.model) ? params.messages : withoutCacheBreakpoints(params.messages),
      max_tokens: params.maxTokens,
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.topP !== undefined ? { top_p: params.topP } : {}),
      ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      // Streaming requests include the thinking so users see progress instead of a blank wait
      ...(params.reasoningEffort === 'none'
        ? { reasoning: { enabled: false } }
        : params.reasoningEffort
          ? { reasoning: { effort: params.reasoningEffort, exclude: !stream } }
          : {}),
      ...(params.providerPreferences && Object.keys(params.providerPreferences).length ? { provider: params.providerPreferences } : {}),
      ...(params.sessionId ? { session_id: params.sessionId } : {}),
      ...(params.webSearch?.style === 'tool'
        ? {
            // Server tool: OpenRouter runs the searches the model asks for (e.g. one per framework)
            tools: [
              {
                type: 'openrouter:web_search',
                parameters: {
                  engine: params.webSearch.engine,
                  ...(params.webSearch.mode ? { mode: params.webSearch.mode } : {}),
                  max_results: params.webSearch.maxResults,
                  max_total_results: params.webSearch.maxResults * params.webSearch.maxSearches,
                  // Hard cap on searches in this request (each one is billed)
                  max_uses: params.webSearch.maxSearches,
                  search_context_size: 'medium',
                },
              },
            ],
            max_tool_calls: params.webSearch.maxSearches,
          }
        : {}),
      ...(plugins.length ? { plugins } : {}),
      usage: { include: true },
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    } as any;
  }

  private requestOptions(params: ChatParams) {
    return {
      timeout: params.timeoutMs,
      signal: params.signal,
      headers: { 'X-Request-Id': params.requestId },
    };
  }

  /** url_citation annotations → { title, url } (the web plugin sends them as the answer starts). */
  static readSources(annotations: unknown): WebSource[] {
    if (!Array.isArray(annotations)) return [];
    const out: WebSource[] = [];
    for (const a of annotations) {
      const c = a?.type === 'url_citation' ? a.url_citation : undefined;
      if (typeof c?.url === 'string' && /^https?:\/\//.test(c.url)) {
        out.push({ url: c.url, title: typeof c.title === 'string' && c.title.trim() ? c.title.trim().slice(0, 200) : c.url });
      }
    }
    return out;
  }

  private static readUsage(usage: any): UsageRecord {
    if (!usage) return {};
    const cost = Number(usage.cost);
    // The docs say `server_tool_use`; the API currently sends `server_tool_use_details`
    const searches = Number((usage.server_tool_use_details ?? usage.server_tool_use)?.web_search_requests);
    return {
      inputTokens: usage.prompt_tokens ?? undefined,
      outputTokens: usage.completion_tokens ?? undefined,
      providerCostUsd: Number.isFinite(cost) ? cost : undefined,
      ...(Number.isFinite(searches) && searches > 0 ? { webSearches: searches } : {}),
    };
  }

  static toError(err: any, signal?: AbortSignal): OpenRouterError {
    if (err instanceof OpenRouterError) return err;
    if (signal?.aborted || err?.name === 'APIUserAbortError' || err?.name === 'AbortError') {
      return new OpenRouterError('aborted', 'Request aborted');
    }
    if (err?.name === 'APIConnectionTimeoutError') return new OpenRouterError('timeout', 'Request timed out');

    const status: number | undefined = err?.status;
    const message = String(err?.error?.message ?? err?.message ?? 'Unknown provider error');
    if (status === 429) return new OpenRouterError('rate_limited', message, status);
    if (status === 401 || status === 402 || status === 403) return new OpenRouterError('auth', message, status);
    if (status === 404) return new OpenRouterError('model_unavailable', message, status);
    if (status === 400 && /context|too long|maximum.*tokens/i.test(message)) {
      return new OpenRouterError('context_length', message, status);
    }
    if (status === 408) return new OpenRouterError('timeout', message, status);
    if (status && status >= 500) return new OpenRouterError('server', message, status);
    if (err?.name === 'APIConnectionError') return new OpenRouterError('server', message);
    return new OpenRouterError('unknown', message, status);
  }

  async complete(params: ChatParams): Promise<ChatResult> {
    try {
      const completion: any = await this.getClient().chat.completions.create(
        this.buildBody(params, false),
        this.requestOptions(params),
      );
      // OpenRouter can return 200 with an error object when the upstream provider fails
      if (completion?.error) throw Object.assign(new Error(completion.error.message), { status: completion.error.code });
      const choice = completion.choices?.[0];
      return {
        content: choice?.message?.content ?? '',
        finishReason: choice?.finish_reason ?? null,
        servedModel: completion.model ?? params.model,
        usage: OpenRouterClient.readUsage(completion.usage),
      };
    } catch (err) {
      throw OpenRouterClient.toError(err, params.signal);
    }
  }

  async *stream(params: ChatParams): AsyncGenerator<StreamEvent> {
    let finishReason: string | null = null;
    let servedModel = params.model;
    let usage: UsageRecord = {};
    try {
      const stream: any = await this.getClient().chat.completions.create(
        this.buildBody(params, true),
        this.requestOptions(params),
      );
      for await (const chunk of stream) {
        if (chunk?.error) throw Object.assign(new Error(chunk.error.message), { status: chunk.error.code });
        if (chunk.model) servedModel = chunk.model;
        const choice = chunk.choices?.[0];
        const content = choice?.delta?.content;
        // OpenRouter streams thinking as delta.reasoning (some providers use reasoning_content)
        const reasoning = choice?.delta?.reasoning ?? choice?.delta?.reasoning_content;
        if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', content: reasoning };
        const sources = OpenRouterClient.readSources(choice?.delta?.annotations);
        if (sources.length) yield { type: 'sources', sources };
        if (content) yield { type: 'delta', content };
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk.usage) usage = OpenRouterClient.readUsage(chunk.usage);
      }
    } catch (err) {
      throw OpenRouterClient.toError(err, params.signal);
    }
    // The SDK ends an aborted stream quietly instead of throwing (openai 6.x). Without this, a
    // stall cut by the gateway's watchdog (or the user's Stop) looked like a finished, empty
    // answer: "Model returned an empty response", and the stalled model was picked again (Dec 2026)
    if (params.signal?.aborted) throw new OpenRouterError('aborted', 'Request aborted');
    yield { type: 'done', finishReason, servedModel, usage };
  }
}
