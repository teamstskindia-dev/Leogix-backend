import { MODEL_CATALOG } from './model-catalog.js';
import { TASK_TYPES, type AutoCostTier, type Complexity, type ModelTier, type PromptClassification, type ProviderPreferences, type ReasoningEffort, type TaskType, type UserTier } from '../llm.types.js';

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
  // Prompt types (pgvector): the prompt is embedded and matched to the closest text prompt types
  // (src/llm/prompt-types); their five models, by percentage, decide which model answers.
  // Off, or no type close enough: the family rules and quality scores below decide as before.
  promptTypes: {
    enabled: boolean;
    embeddingModel: string;
    // Cosine similarity the closest type needs, or the prompt matches no type (0..1)
    minSimilarity: number;
    // How many of the closest types are combined
    topTypes: number;
    // Other types count only within this distance of the closest one
    margin: number;
    // How strongly the closest type dominates the others (smaller = more)
    temperature: number;
    // Embedding call limit; on timeout the request is routed without prompt types
    timeoutMs: number;
    // Write the catalog to the database (and embed changed types) when the app starts
    syncOnStartup: boolean;
    // A type's model is skipped (as answer and as backup) when its catalog quality for the
    // request's task is below this, e.g. a weak maths model for a puzzle
    minTaskQuality: number;
    // Image prompt types (src/images/prompt-types): the picture's kind picks the image model.
    // Independent of `enabled`: free mode still pays for pictures, so they are still routed.
    imagesEnabled: boolean;
    // Video prompt types (src/videos/prompt-types): the clip's kind ranks the video models.
    // Independent of `enabled` too: videos are paid in free mode as well.
    videosEnabled: boolean;
    // Video edit types (src/videos/prompt-types/video-edit-type-catalog.ts): the kind of change asked
    // for in Leo's clip picks the way it is made (edit model, face from a photo, or ffmpeg)
    videoEditsEnabled: boolean;
    // Always the matched types' #1 model (text and image), on every plan and for every complexity:
    // the plan's model tier and budget no longer apply, only the safety caps below (and what the
    // request needs: images, context size, JSON). Off: the best model within the plan's limits.
    bestModel: boolean;
    // Safety cap for one text request answered this way (USD, estimated)
    maxCostUsd: number;
    // Safety cap for one picture made this way (USD)
    imageMaxCostUsd: number;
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
  // Low-complexity requests of these kinds ("hi", "what is GST") always get the cheapest model that
  // meets the quality bar, whatever the plan's strategy: a pricier model doesn't answer them better
  cheapestForSimple: TaskType[];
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
  // A model that thinks first may send nothing while it thinks (OpenAI models don't stream their
  // reasoning): it gets this long for its first token, then streamIdleTimeoutMs between tokens
  reasoningFirstTokenTimeoutMs: number;
  maxRetriesSameModel: number; // transient errors only (429 / 5xx / timeout)
  maxFallbacks: number; // switch to the next candidate
  // Tried once more when every planned model failed before answering, so the user gets an answer
  // instead of "couldn't answer": a fast model that doesn't think and reads pictures. Empty = off
  lastResortModel: string;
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

/**
 * Whether "needs high accuracy" raises the quality bar and the model tier. Not for research that isn't
 * complex: its accuracy comes from the web results it is given, and the raised bar left only premium
 * models for Pro ("is it true that ... today": Claude Sonnet, ~10x Claude Haiku per answer, Dec 2026).
 */
export function accuracyRaisesBar(c: Pick<PromptClassification, 'accuracyRequirement' | 'taskType' | 'complexity'>): boolean {
  return c.accuracyRequirement === 'high' && !(c.taskType === 'research' && c.complexity !== 'high');
}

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
        // Pro's everyday questions at 'high' went to premium models ("learn JavaScript in depth" ->
        // gemini-4-hydrogen, $1.5 / $7.5 per 1M, Dec 2026); the most capable band stays for complex ones
        pro: { standard: costTier(env.ROUTER_AUTO_COST_TIER_PRO, 'medium'), complex: costTier(env.ROUTER_AUTO_COST_TIER_PRO_COMPLEX, 'max') },
      },
      maxOutputPricePerMTok: {
        guest: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_GUEST, 10),
        free: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_FREE, 10),
        pro: num(env.ROUTER_AUTO_MAX_OUTPUT_PRICE_PRO, 25),
      },
      providerSort: sort === 'latency' || sort === 'throughput' || sort === 'price' ? sort : undefined,
      // Only models in Leo's catalog (quality scores, pricing, provider rules): unrestricted, the Auto
      // Router picked models Leo knows nothing about (gemini-4-hydrogen, glm-5.4, gpt-6-luna, Dec 2026)
      allowedModels: env.ROUTER_AUTO_ALLOWED_MODELS === undefined ? MODEL_CATALOG.filter((m) => m.enabled).map((m) => m.id) : list(env.ROUTER_AUTO_ALLOWED_MODELS),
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
      // 8 full page extracts made a search answer 12-24k input tokens (Dec 2026); 5 still covers a topic
      maxResults: num(env.ROUTER_WEB_SEARCH_RESULTS, 5),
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
    promptTypes: {
      // Free mode routes between free models only, which the prompt types don't list
      enabled: !freeMode && bool(env.ROUTER_PROMPT_TYPES, true),
      // 1536 dimensions, matching vector(1536) in the prompt_types table
      embeddingModel: env.ROUTER_PROMPT_TYPES_EMBEDDING_MODEL || 'openai/text-embedding-3-small',
      // A short prompt and a type's long description score 0.2-0.4 even when they match (a PHP page
      // request: 0.35 to Coding), so this is only a floor against unrelated text; which type is
      // closest decides (see combinePromptTypes). 0.3 here left 49 of 50 prompts unmatched.
      minSimilarity: num(env.ROUTER_PROMPT_TYPES_MIN_SIMILARITY, 0.2),
      topTypes: Math.max(1, num(env.ROUTER_PROMPT_TYPES_TOP, 3)),
      margin: num(env.ROUTER_PROMPT_TYPES_MARGIN, 0.05),
      temperature: num(env.ROUTER_PROMPT_TYPES_TEMPERATURE, 0.02),
      // Runs alongside the classifier (which takes longer), so a few seconds cost nothing; 1.5 s
      // timed out on slow OpenRouter moments and then paused prompt types for a minute
      timeoutMs: num(env.ROUTER_PROMPT_TYPES_TIMEOUT_MS, 3000),
      syncOnStartup: bool(env.ROUTER_PROMPT_TYPES_SYNC, true),
      minTaskQuality: num(env.ROUTER_PROMPT_TYPES_MIN_TASK_QUALITY, 6),
      imagesEnabled: bool(env.ROUTER_IMAGE_PROMPT_TYPES, true),
      videosEnabled: bool(env.ROUTER_VIDEO_PROMPT_TYPES, true),
      videoEditsEnabled: bool(env.ROUTER_VIDEO_EDIT_TYPES, true),
      bestModel: bool(env.ROUTER_PROMPT_TYPES_BEST_MODEL, true),
      // High thinking for every answer: the cost estimate counts it (3x), so the caps are 3x too
      maxCostUsd: num(env.ROUTER_PROMPT_TYPES_MAX_COST_USD, 0.75),
      imageMaxCostUsd: num(env.ROUTER_IMAGE_PROMPT_TYPES_MAX_COST_USD, 0.1),
    },
    // Free families (gemma, nemotron, cohere) only appear in paid mode when freeModels is on
    familyRules: {
      casual: ['gemini', 'qwen', 'claude', 'gpt-oss', 'gemma', 'nemotron'],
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
      // Signed-in plans: 3x the earlier caps, as every answer now thinks at "high" (the estimate
      // counts it as 3x output). Guests stay on economy models.
      guest: { maxRequestCostUsd: num(env.ROUTER_BUDGET_GUEST_USD, 0.01), maxModelTier: 'standard', strategy: strategy(env.ROUTER_STRATEGY_GUEST, 'balanced') },
      free: { maxRequestCostUsd: num(env.ROUTER_BUDGET_FREE_USD, 0.06), maxModelTier: 'standard', strategy: strategy(env.ROUTER_STRATEGY_FREE, 'balanced') },
      pro: { maxRequestCostUsd: num(env.ROUTER_BUDGET_PRO_USD, 0.75), maxModelTier: 'premium', strategy: strategy(env.ROUTER_STRATEGY_PRO, 'best') },
    },
    cheapestForSimple: (env.ROUTER_CHEAPEST_SIMPLE_TASKS === undefined ? ['casual', 'general'] : list(env.ROUTER_CHEAPEST_SIMPLE_TASKS)).filter(
      (t): t is TaskType => (TASK_TYPES as readonly string[]).includes(t),
    ),
    overBudgetPolicy:
      env.ROUTER_OVER_BUDGET_POLICY === 'reject' ? 'reject' : 'best_affordable_with_notice',
    pricingTtlMs: num(env.ROUTER_PRICING_TTL_MS, 6 * 60 * 60 * 1000),
    stalePricingSafetyFactor: num(env.ROUTER_STALE_PRICING_FACTOR, 1.25),
    requestTimeoutMs: num(env.ROUTER_REQUEST_TIMEOUT_MS, 90_000),
    streamIdleTimeoutMs: num(env.ROUTER_STREAM_IDLE_TIMEOUT_MS, 25_000),
    freeFirstTokenTimeoutMs: num(env.ROUTER_FREE_FIRST_TOKEN_TIMEOUT_MS, 6_000),
    // 25 s cut maths questions off while the model was still thinking silently (Dec 2026)
    reasoningFirstTokenTimeoutMs: num(env.ROUTER_REASONING_FIRST_TOKEN_TIMEOUT_MS, 75_000),
    maxRetriesSameModel: num(env.ROUTER_MAX_RETRIES, 1),
    // Free models are flaky/rate-limited, so allow one more hop there (they cost nothing)
    maxFallbacks: num(env.ROUTER_MAX_FALLBACKS, freeMode ? 2 : 1),
    lastResortModel: freeMode ? '' : (env.ROUTER_LAST_RESORT_MODEL ?? 'google/gemini-2.5-flash-lite'),
    maxContinuations: num(env.ROUTER_MAX_CONTINUATIONS, 2),
    retryBackoffMs: 600,
    unhealthyCooldownMs: num(env.ROUTER_UNHEALTHY_COOLDOWN_MS, 60_000),
    evaluationOverrides: json(env.ROUTER_EVAL_OVERRIDES, {}),
    disabledModels: list(env.ROUTER_DISABLED_MODELS),
  };
}

export const ROUTING_CONFIG = Symbol('ROUTING_CONFIG');
