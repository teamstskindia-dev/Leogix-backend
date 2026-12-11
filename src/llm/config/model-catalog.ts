import type { ModelSpec, ProviderPreferences, TaskType } from '../llm.types.js';

/**
 * Curated model registry. IDs are exact OpenRouter model ids (verified against
 * https://openrouter.ai/api/v1/models on 2026-10-09).
 *
 * - Pricing here is only a FALLBACK. Live pricing/context/availability is pulled from
 *   OpenRouter by ModelRegistryService and replaces these numbers at runtime.
 * - `quality` scores (1-10 per task) are editorial starting points. Tune them with real
 *   evaluation results via ROUTER_EVAL_OVERRIDES instead of trusting them blindly.
 * - To add a model: append an entry here (and to the frontend model picker if it should be pinnable).
 */

// Order: casual, general, coding, debugging, logical, reasoning, mathematical,
//        writing, summarization, research, technical_analysis
function q(
  casual: number, general: number, coding: number, debugging: number, logical: number, reasoning: number,
  mathematical: number, writing: number, summarization: number, research: number, technical_analysis: number,
): Record<TaskType, number> {
  return {
    casual, general, coding, debugging, logical, reasoning, mathematical,
    writing, summarization, research, technical_analysis,
  };
}

// The fastest server that charges at most the model's OpenRouter list price, which is the price the
// router compares models by. gpt-oss used to be pinned to Groq for speed, but Groq bills gpt-oss-120b
// $0.33 / $0.71 per 1M tokens against a $0.09 / $0.36 list price: it cost ~3x what the router assumed,
// and more than Claude Haiku for casual chat (Dec 2026). Caps in USD per 1M tokens.
const fastestUpTo = (prompt: number, completion: number): ProviderPreferences => ({
  sort: 'throughput',
  max_price: { prompt, completion },
  allow_fallbacks: true,
});

export const MODEL_CATALOG: ModelSpec[] = [
  // ---------- Economy ----------
  {
    id: 'openai/gpt-oss-20b',
    family: 'gpt-oss',
    displayName: 'GPT-OSS 20B',
    tier: 'economy',
    enabled: true,
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    latency: 'fast',
    reliability: 0.97,
    reasoning: true,
    reasoningAlwaysOn: true,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 6, 6, 5, 6, 6, 7, 5, 6, 5, 5),
    fallbackPricing: { inputPerMTok: 0.018, outputPerMTok: 0.09 },
    // List $0.03 / $0.13; Groq $0.17 / $0.36
    providerPreferences: fastestUpTo(0.04, 0.18),
  },
  {
    id: 'openai/gpt-oss-120b',
    family: 'gpt-oss',
    displayName: 'GPT-OSS 120B',
    tier: 'economy',
    enabled: true,
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    latency: 'fast',
    reliability: 0.97,
    reasoning: true,
    reasoningAlwaysOn: true,
    supportsJson: true,
    multimodal: false,
    quality: q(8, 8, 7, 7, 7, 7, 8, 7, 7, 7, 7),
    fallbackPricing: { inputPerMTok: 0.037, outputPerMTok: 0.17 },
    // List $0.09 / $0.36; Groq $0.33 / $0.71
    providerPreferences: fastestUpTo(0.1, 0.4),
  },
  {
    id: 'qwen/qwen3.7-flash',
    family: 'qwen',
    displayName: 'Qwen 3.7 Flash',
    tier: 'economy',
    enabled: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    latency: 'fast',
    reliability: 0.95,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 7, 7, 6, 6, 6, 7, 6, 7, 6, 6),
    fallbackPricing: { inputPerMTok: 0.03, outputPerMTok: 0.13 },
  },
  {
    id: 'qwen/qwen3-coder-30b-a3b-instruct',
    family: 'qwen',
    displayName: 'Qwen3 Coder 30B',
    tier: 'economy',
    enabled: true,
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    latency: 'fast',
    reliability: 0.95,
    reasoning: false,
    supportsJson: true,
    multimodal: false,
    quality: q(5, 5, 7, 7, 5, 5, 5, 4, 5, 4, 6),
    fallbackPricing: { inputPerMTok: 0.07, outputPerMTok: 0.28 },
  },
  {
    id: 'google/gemini-2.5-flash-lite',
    family: 'gemini',
    displayName: 'Gemini 2.5 Flash Lite',
    tier: 'economy',
    enabled: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    latency: 'fast',
    reliability: 0.97,
    reasoning: false,
    supportsJson: true,
    multimodal: true,
    quality: q(8, 7, 5, 5, 5, 5, 5, 7, 8, 7, 5),
    fallbackPricing: { inputPerMTok: 0.1, outputPerMTok: 0.4 },
  },
  {
    id: 'anthropic/claude-haiku-5.5',
    family: 'claude',
    displayName: 'Claude Haiku 5.5',
    tier: 'economy',
    enabled: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    latency: 'fast',
    reliability: 0.98,
    // Optional thinking (off for simple messages, on for harder ones): it streams a summary of it
    reasoning: true,
    reasoningOptional: true,
    supportsJson: true,
    multimodal: true,
    quality: q(8, 8, 8, 8, 8, 8, 7, 9, 9, 8, 8),
    fallbackPricing: { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  },
  {
    id: 'deepseek/deepseek-v3.2',
    family: 'deepseek',
    displayName: 'DeepSeek V3.2',
    tier: 'economy',
    enabled: true,
    contextWindow: 163_840,
    maxOutputTokens: 32_768,
    latency: 'medium',
    reliability: 0.93,
    reasoning: false,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 8, 8, 8, 8, 8, 8, 7, 8, 7, 8),
    fallbackPricing: { inputPerMTok: 0.259, outputPerMTok: 0.42 },
  },

  // ---------- Standard ----------
  {
    id: 'openai/gpt-5-mini',
    family: 'gpt',
    displayName: 'GPT-5 Mini',
    tier: 'standard',
    enabled: true,
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    latency: 'medium',
    reliability: 0.98,
    reasoning: true,
    // OpenAI's reasoning models refuse a request with thinking turned off ("Reasoning is mandatory")
    reasoningAlwaysOn: true,
    supportsJson: true,
    multimodal: true,
    quality: q(7, 8, 8, 8, 8, 8, 9, 8, 8, 8, 8),
    fallbackPricing: { inputPerMTok: 0.25, outputPerMTok: 2.0 },
  },
  {
    id: 'moonshotai/kimi-k2.6',
    family: 'kimi',
    displayName: 'Kimi K2.6',
    tier: 'standard',
    enabled: true,
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    latency: 'medium',
    reliability: 0.94,
    reasoning: false,
    supportsJson: true,
    multimodal: true,
    quality: q(7, 8, 9, 8, 8, 8, 8, 8, 8, 8, 8),
    fallbackPricing: { inputPerMTok: 0.465, outputPerMTok: 2.45 },
  },
  {
    id: 'deepseek/deepseek-v4-pro',
    family: 'deepseek',
    displayName: 'DeepSeek V4 Pro',
    tier: 'standard',
    enabled: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    latency: 'slow',
    reliability: 0.92,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 8, 9, 9, 9, 9, 9, 7, 8, 8, 9),
    fallbackPricing: { inputPerMTok: 0.955, outputPerMTok: 1.911 },
  },

  // ---------- Premium ----------
  {
    id: 'anthropic/claude-sonnet-5.5',
    family: 'claude',
    displayName: 'Claude Sonnet 5.5',
    tier: 'premium',
    enabled: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    latency: 'medium',
    reliability: 0.98,
    reasoning: true,
    reasoningOptional: true,
    supportsJson: true,
    multimodal: true,
    quality: q(9, 9, 10, 10, 9, 9, 9, 10, 9, 9, 10),
    fallbackPricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  },
  {
    id: 'openai/gpt-6-sol',
    family: 'gpt',
    displayName: 'GPT-6 Sol',
    tier: 'premium',
    enabled: true,
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    latency: 'medium',
    reliability: 0.98,
    reasoning: true,
    // OpenAI's reasoning models refuse a request with thinking turned off ("Reasoning is mandatory")
    reasoningAlwaysOn: true,
    supportsJson: true,
    multimodal: false,
    quality: q(9, 9, 10, 9, 10, 10, 10, 9, 9, 9, 10),
    fallbackPricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  },
];

export const CATALOG_MODEL_IDS: string[] = MODEL_CATALOG.map((m) => m.id);
