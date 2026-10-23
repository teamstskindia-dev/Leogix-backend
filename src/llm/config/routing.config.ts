import type { AutoCostTier, Complexity, ModelTier, ProviderPreferences, ReasoningEffort, TaskType, UserTier } from '../llm.types.js';

/**
 * All routing knobs live here. Defaults are sensible for a small product; every value
 * that matters for cost can be overridden from the environment without code changes.
 */
export interface RoutingConfig {
  // Testing without credits: route only between OpenRouter `:free` models
  freeMode: boolean;
  // Hybrid routing: simple requests go to Leo's own four layers (cheapest good model, fast);
  // from `minComplexity` up, OpenRouter's Auto Router picks the model from what the market uses
  // for that kind of task, with Leo's own pick as the fallback.
  autoRouter: {
    enabled: boolean;
    model: string;
    minComplexity: Complexity;
    // Band of models per plan: low | medium | high | xhigh | max (most capable).
    // `standard` for medium requests, `complex` for high-complexity ones.
    costTier: Record<UserTier, { standard: AutoCostTier; complex: AutoCostTier }>;
    // Highest output price per 1M tokens per plan (0 = no cap), so one message can't get expensive
    maxOutputPricePerMTok: Record<UserTier, number>;
    // Fastest server first for whichever model is picked
    providerSort?: ProviderPreferences['sort'];
    allowedModels: string[];
    excludedModels: string[];
  };
  // Paid mode: also route simple requests to OpenRouter's free models (cost $0). Free models are
  // rate-limited (20/min, 1000/day with purchased credits), so a paid model is always the fallback.
  freeModels: { enabled: boolean; maxComplexity: Complexity };
  // Live web search: OpenRouter web plugin engine + mode (parallel/fast = $0.001 per search)
  // plugin = one guaranteed search with the user's message; tool = the model runs its own searches
  // (one per part, up to maxSearches); auto = plugin, or tool when the question asks about several things
  webSearch: { style: 'auto' | 'tool' | 'plugin'; engine: string; mode?: string; maxResults: number; maxSearches: number };
  // Layer 1
  classifier: {
    llmEnabled: boolean;
    llmModel: string; // cheap model used ONLY for ambiguous prompts
    confidenceThreshold: number; // below this, rules are considered insufficient
    timeoutMs: number;
    maxTokens: number;
  };
  // Layer 2: which families may handle each task (order = preference, used for tie-breaks)
  familyRules: Record<TaskType, string[]>;
  // Highest model tier a request of this complexity may use
  complexityTierCeiling: Record<Complexity, ModelTier>;
  // Layer 3/4
  minQuality: Record<Complexity, number>;
  highAccuracyBonus: number;
  outputTokenEstimates: Record<TaskType, Record<Complexity, number>>;
  reasoningOverhead: Record<ReasoningEffort, number>; // multiplier on output tokens (cost estimate)
  // Extra max_tokens headroom for thinking models: reasoning tokens count against max_tokens,
  // and without this they can use the whole allowance and return an empty/truncated answer
  reasoningTokenBudget: Record<ReasoningEffort, number>;
  maxOutputTokensCap: number;
  contextSafetyFactor: number;
  // Per user tier: budget per request (USD) and highest tier allowed
  // strategy among models that meet the quality bar and budget:
  //   cheapest = the cheapest one; balanced = the best one costing at most 3x the cheapest;
  //   best = the best one the budget allows
  userTiers: Record<UserTier, { maxRequestCostUsd: number; maxModelTier: ModelTier; strategy: RoutingStrategy }>;
  overBudgetPolicy: 'best_affordable_with_notice' | 'reject';
  // Pricing freshness
  pricingTtlMs: number;
  stalePricingSafetyFactor: number;
  // Execution
  requestTimeoutMs: number;
  // Streaming: max silence (no thinking, no text) before switching to the next candidate
  streamIdleTimeoutMs: number;
  // A free model that hasn't sent its first token by then is skipped for the paid backup
  freeFirstTokenTimeoutMs: number;
  maxRetriesSameModel: number; // transient errors only (429 / 5xx / timeout)
  maxFallbacks: number; // switch to the next candidate
  maxContinuations: number; // answer hit max_tokens: ask the same model to carry on (0 = off)
  retryBackoffMs: number;
  // How long a rate-limited / unavailable model is skipped by the router (0 = never)
  unhealthyCooldownMs: number;
  // Evaluation results override editorial quality scores: { "model/id": { "coding": 9 } }
  evaluationOverrides: Record<string, Partial<Record<TaskType, number>>>;
  disabledModels: string[];
}

export const TIER_RANK: Record<ModelTier, number> = { economy: 0, standard: 1, premium: 2 };
export const COMPLEXITY_RANK: Record<Complexity, number> = { low: 0, medium: 1, high: 2 };

/** OpenRouter free endpoints: $0, but rate-limited. */
export const isFreeModel = (id: string) => id.endsWith(':free');

function num(value: string | undefined, fallback: number): number {
  const n = value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export type RoutingStrategy = 'cheapest' | 'balanced' | 'best';
function strategy(value: string | undefined, fallback: RoutingStrategy): RoutingStrategy {
  return value === 'cheapest' || value === 'balanced' || value === 'best' ? value : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === 'true' || value === '1';
}

function json<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const COST_TIERS: AutoCostTier[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const costTier = (value: string | undefined, fallback: AutoCostTier): AutoCostTier =>
  COST_TIERS.find((t) => t === value) ?? fallback;
const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function loadRoutingConfig(env: Record<string, string | undefined> = process.env): RoutingConfig {
  const freeMode = bool(env.ROUTER_FREE_MODE, false);
  const sort = env.ROUTER_AUTO_PROVIDER_SORT ?? 'latency';
  return {
    freeMode,
    autoRouter: {
      // ROUTER_ENGINE=leo switches back to Leo's own router only
      enabled: !freeMode && (env.ROUTER_ENGINE ?? 'openrouter-auto') === 'openrouter-auto',
      model: env.ROUTER_AUTO_MODEL || 'openrouter/auto',
      // low = every request (most expensive); medium = simple ones stay on Leo's cheap layers
      minComplexity: (['low', 'medium', 'high'] as const).find((c) => c === env.ROUTER_AUTO_MIN_COMPLEXITY) ?? 'medium',
      // Stronger bands only for harder requests; Pro may reach the most capable band
      costTier: {
        guest: { standard: costTier(env.ROUTER_AUTO_COST_TIER_GUEST, 'medium'), complex: costTier(env.ROUTER_AUTO_COST_TIER_GUEST_COMPLEX, 'high') },
        free: { standard: costTier(env.ROUTER_AUTO_COST_TIER_FREE, 'medium'), complex: costTier(env.ROUTER_AUTO_COST_TIER_FREE_COMPLEX, 'high') },
        pro: { standard: costTier(env.ROUTER_AUTO_COST_TIER_PRO, 'high'), complex: costTier(env.ROUTER_AUTO_COST_TIER_PRO_COMPLEX, 'max') },
      },
      maxOutputPricePerMTok: {
        guest: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_GUEST, 10),
        free: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_FREE, 10),
        pro: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_PRO, 25),
      },
      providerSort: sort === 'latency' || sort === 'throughput' || sort === 'price' ? sort : undefined,
      allowedModels: list(env.ROUTER_AUTO_ALLOWED_MODELS),
      excludedModels: list(env.ROUTER_AUTO_EXCLUDED_MODELS),
    },
    freeModels: {
      // Off by default: free endpoints were slow (queues, rate limits) and weaker than users expect
      enabled: !freeMode && bool(env.ROUTER_USE_FREE_MODELS, false),
      maxComplexity: (['low', 'medium', 'high'] as const).find((c) => c === env.ROUTER_FREE_MODELS_MAX_COMPLEXITY) ?? 'low',
    },
    webSearch: {
      style: env.ROUTER_WEB_SEARCH_STYLE === 'plugin' || env.ROUTER_WEB_SEARCH_STYLE === 'tool' ? env.ROUTER_WEB_SEARCH_STYLE : 'auto',
      maxSearches: num(env.ROUTER_WEB_SEARCH_MAX, 3),
      // Exa returns full page extracts (Parallel fast gave thin snippets and weak answers): ~$0.007
      engine: env.ROUTER_WEB_SEARCH_ENGINE || 'exa',
      mode: env.ROUTER_WEB_SEARCH_MODE || undefined,
      maxResults: num(env.ROUTER_WEB_SEARCH_RESULTS, 8),
    },
    classifier: {
      // Off by default in free mode: every extra call eats the small daily free quota
      llmEnabled: bool(env.ROUTER_CLASSIFIER_LLM_ENABLED, !freeMode),
      llmModel: env.ROUTER_CLASSIFIER_MODEL || 'google/gemini-2.5-flash-lite',
      // Below this the rules ask the decider model. 0.7 sends every non-obvious prompt to it (about
      // $0.00003 each), so routing follows what the user means rather than keywords.
      confidenceThreshold: num(env.ROUTER_CLASSIFIER_CONFIDENCE_THRESHOLD, 0.7),
      timeoutMs: num(env.ROUTER_CLASSIFIER_TIMEOUT_MS, 3000),
      maxTokens: 120,
    },
    // Free families (gemma, nemotron, cohere) only appear in paid mode when freeModels is on
    familyRules: {
      casual: ['gpt-oss', 'qwen', 'gemini', 'claude', 'gemma', 'nemotron'],
      general: ['gpt-oss', 'qwen', 'gemini', 'claude', 'deepseek', 'gpt', 'kimi', 'gemma', 'nemotron'],
      coding: ['qwen', 'deepseek', 'kimi', 'gpt-oss', 'claude', 'gpt', 'nemotron', 'cohere'],
      debugging: ['deepseek', 'qwen', 'kimi', 'claude', 'gpt', 'gpt-oss', 'nemotron', 'cohere'],
      logical: ['gpt-oss', 'deepseek', 'qwen', 'gpt', 'claude', 'kimi', 'nemotron'],
      reasoning: ['gpt-oss', 'deepseek', 'qwen', 'gpt', 'claude', 'kimi', 'nemotron'],
      mathematical: ['gpt-oss', 'deepseek', 'qwen', 'gpt', 'claude', 'nemotron'],
      writing: ['claude', 'gpt', 'gemini', 'gpt-oss', 'kimi', 'deepseek', 'gemma', 'nemotron'],
      summarization: ['gemini', 'claude', 'qwen', 'gpt-oss', 'deepseek', 'gemma', 'nemotron'],
      research: ['gpt', 'claude', 'gemini', 'deepseek', 'kimi', 'gpt-oss', 'nemotron'],
      technical_analysis: ['claude', 'gpt', 'deepseek', 'kimi', 'gpt-oss', 'qwen', 'nemotron'],
    },
    complexityTierCeiling: { low: 'economy', medium: 'standard', high: 'premium' },
    // Per task quality bar (catalog scores): simple requests accept a good free/cheap model, harder
    // ones need a strong one. The weakest models (scores 5-6) no longer answer everyday questions.
    minQuality: {
      low: num(env.ROUTER_MIN_QUALITY_LOW, 8),
      medium: num(env.ROUTER_MIN_QUALITY_MEDIUM, 8),
      high: num(env.ROUTER_MIN_QUALITY_HIGH, 8),
    },
    highAccuracyBonus: 1,
    outputTokenEstimates: {
      casual: { low: 80, medium: 200, high: 400 },
      general: { low: 300, medium: 700, high: 1400 },
      coding: { low: 500, medium: 1400, high: 3000 },
      debugging: { low: 500, medium: 1200, high: 2500 },
      logical: { low: 300, medium: 800, high: 1600 },
      reasoning: { low: 400, medium: 1000, high: 2000 },
      mathematical: { low: 300, medium: 900, high: 1800 },
      writing: { low: 350, medium: 900, high: 2000 },
      summarization: { low: 250, medium: 500, high: 1000 },
      research: { low: 600, medium: 1400, high: 2800 },
      technical_analysis: { low: 600, medium: 1500, high: 3000 },
    },
    reasoningOverhead: { none: 1, low: 1.3, medium: 2, high: 3 },
    // 'none' keeps a small buffer for models that think anyway
    reasoningTokenBudget: { none: 512, low: 1536, medium: 4096, high: 8192 },
    maxOutputTokensCap: num(env.ROUTER_MAX_OUTPUT_TOKENS, 8192),
    contextSafetyFactor: 1.15,
    userTiers: {
      // Testing phase: guests and logged-in users get good models with a cost cap (balanced);
      // revisit when the paid plan launches
      guest: { maxRequestCostUsd: num(env.ROUTER_BUDGET_GUEST_USD, 0.01), maxModelTier: 'standard', strategy: strategy(env.ROUTER_STRATEGY_GUEST, 'balanced') },
      free: { maxRequestCostUsd: num(env.ROUTER_BUDGET_FREE_USD, 0.02), maxModelTier: 'standard', strategy: strategy(env.ROUTER_STRATEGY_FREE, 'balanced') },
      pro: { maxRequestCostUsd: num(env.ROUTER_BUDGET_PRO_USD, 0.25), maxModelTier: 'premium', strategy: strategy(env.ROUTER_STRATEGY_PRO, 'best') },
    },
    overBudgetPolicy:
      env.ROUTER_OVER_BUDGET_POLICY === 'reject' ? 'reject' : 'best_affordable_with_notice',
    pricingTtlMs: num(env.ROUTER_PRICING_TTL_MS, 6 * 60 * 60 * 1000),
    stalePricingSafetyFactor: num(env.ROUTER_STALE_PRICING_FACTOR, 1.25),
    requestTimeoutMs: num(env.ROUTER_REQUEST_TIMEOUT_MS, 90_000),
    streamIdleTimeoutMs: num(env.ROUTER_STREAM_IDLE_TIMEOUT_MS, 25_000),
    freeFirstTokenTimeoutMs: num(env.ROUTER_FREE_FIRST_TOKEN_TIMEOUT_MS, 6_000),
    maxRetriesSameModel: num(env.ROUTER_MAX_RETRIES, 1),
    // Free models are flaky/rate-limited, so allow one more hop there (they cost nothing)
    maxFallbacks: num(env.ROUTER_MAX_FALLBACKS, freeMode ? 2 : 1),
    maxContinuations: num(env.ROUTER_MAX_CONTINUATIONS, 2),
    retryBackoffMs: 600,
    unhealthyCooldownMs: num(env.ROUTER_UNHEALTHY_COOLDOWN_MS, 60_000),
    evaluationOverrides: json(env.ROUTER_EVAL_OVERRIDES, {}),
    disabledModels: list(env.ROUTER_DISABLED_MODELS),
  };
}

export const ROUTING_CONFIG = Symbol('ROUTING_CONFIG');
