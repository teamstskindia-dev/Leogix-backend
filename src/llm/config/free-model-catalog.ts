import type { ModelSpec, TaskType } from '../llm.types.js';

/**
 * Catalog used when ROUTER_FREE_MODE=true: only OpenRouter `:free` models, so the app can be
 * tested without credits. Free models are rate-limited per ACCOUNT (roughly 50 requests/day
 * without purchased credits), so this is for development/testing, not real traffic.
 *
 * IDs verified against https://openrouter.ai/api/v1/models on 2026-10-09. Free models come
 * and go; the registry marks any that disappear as unavailable. Quality scores are rough
 * editorial guesses (these models are less established) — tune with ROUTER_EVAL_OVERRIDES.
 */

function q(
  casual: number, general: number, coding: number, debugging: number, logical: number, reasoning: number,
  mathematical: number, writing: number, summarization: number, research: number, technical_analysis: number,
): Record<TaskType, number> {
  return {
    casual, general, coding, debugging, logical, reasoning, mathematical,
    writing, summarization, research, technical_analysis,
  };
}

const FREE = { inputPerMTok: 0, outputPerMTok: 0 };

export const FREE_MODEL_CATALOG: ModelSpec[] = [
  // ---------- Economy (small / fast) ----------
  {
    id: 'nvidia/nemotron-3.5-lightning:free',
    family: 'nemotron',
    displayName: 'Nemotron 3.5 Lightning (free)',
    tier: 'economy',
    enabled: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 16_384,
    latency: 'fast',
    reliability: 0.85,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 6, 6, 5, 6, 6, 6, 6, 6, 5, 5),
    fallbackPricing: FREE,
  },
  {
    id: 'google/gemma-4-31b-it:free',
    family: 'gemma',
    displayName: 'Gemma 4 31B (free)',
    tier: 'economy',
    enabled: true,
    contextWindow: 262_144,
    maxOutputTokens: 16_384,
    latency: 'fast',
    reliability: 0.85,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(8, 7, 6, 6, 6, 6, 6, 7, 7, 6, 6),
    fallbackPricing: FREE,
  },
  {
    id: 'cohere/north-mini-code:free',
    family: 'cohere',
    displayName: 'North Mini Code (free)',
    tier: 'economy',
    enabled: true,
    contextWindow: 256_000,
    maxOutputTokens: 16_384,
    latency: 'fast',
    reliability: 0.85,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(5, 5, 7, 7, 5, 5, 5, 4, 5, 4, 6),
    fallbackPricing: FREE,
  },

  // ---------- Standard ----------
  {
    id: 'nvidia/nemotron-3-super-120b-a12b:free',
    family: 'nemotron',
    displayName: 'Nemotron 3 Super 120B (free)',
    tier: 'standard',
    enabled: true,
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    latency: 'medium',
    reliability: 0.85,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(7, 8, 8, 7, 8, 8, 8, 7, 8, 7, 8),
    fallbackPricing: FREE,
  },

  // ---------- Premium (largest free model) ----------
  {
    id: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    family: 'nemotron',
    displayName: 'Nemotron 3 Ultra 550B (free)',
    tier: 'premium',
    enabled: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    latency: 'slow',
    reliability: 0.8,
    reasoning: true,
    supportsJson: true,
    multimodal: false,
    quality: q(8, 9, 9, 8, 9, 9, 9, 8, 8, 8, 9),
    fallbackPricing: FREE,
  },
];

export const FREE_CATALOG_MODEL_IDS: string[] = FREE_MODEL_CATALOG.map((m) => m.id);
