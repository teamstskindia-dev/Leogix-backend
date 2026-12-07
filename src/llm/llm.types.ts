// Contracts between the four routing layers. Each layer consumes the previous layer's
// output and never generates an answer itself.

export const TASK_TYPES = [
  'casual',
  'general',
  'coding',
  'debugging',
  'logical',
  'reasoning',
  'mathematical',
  'writing',
  'summarization',
  'research',
  'technical_analysis',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export type Complexity = 'low' | 'medium' | 'high';
// 'none' = ask thinking models to skip reasoning (greetings / small talk)
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';
export type ContextRequirement = 'small' | 'medium' | 'large';
export type AccuracyRequirement = 'normal' | 'high';
export type ResponseFormat = 'text' | 'code' | 'json' | 'structured';
export type ClassificationMethod = 'rules' | 'rules+context' | 'llm' | 'fallback';

export type ModelTier = 'economy' | 'standard' | 'premium';
export type LatencyClass = 'fast' | 'medium' | 'slow';
export type PricingSource = 'live' | 'stale' | 'fallback';

// ---------- Layer 1 ----------

export interface ClassifierMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ClassificationInput {
  // Full conversation, last item is the current user prompt
  messages: ClassifierMessage[];
  systemPromptTokens: number;
}

export interface PromptClassification {
  taskType: TaskType;
  complexity: Complexity;
  reasoningRequired: boolean;
  codingRequired: boolean;
  contextRequirement: ContextRequirement;
  accuracyRequirement: AccuracyRequirement;
  responseFormat: ResponseFormat;
  multimodalRequired: boolean;
  confidence: number; // 0..1
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  method: ClassificationMethod;
  signals: string[]; // which rules fired, for debugging/analytics
  // The decider model judged that the answer needs current information from the web
  needsWebSearch?: boolean;
}

// ---------- Model registry ----------

export interface ModelPricing {
  inputPerMTok: number; // USD per 1M input tokens
  outputPerMTok: number; // USD per 1M output tokens
  source: PricingSource;
  fetchedAt?: number;
}

export interface ModelSpec {
  id: string; // exact OpenRouter model id
  family: string;
  displayName: string;
  tier: ModelTier;
  enabled: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  latency: LatencyClass;
  reliability: number; // 0..1, from evaluation / incident history
  reasoning: boolean; // reasoning-capable (thinking) model
  // Thinking can't be switched off (e.g. gpt-oss): 'none' is sent as the lowest effort instead
  reasoningAlwaysOn?: boolean;
  // Thinking is off unless asked for (Claude): 'none' sends no reasoning setting at all, because
  // an explicit "reasoning disabled" made Haiku write its notes into the reply now and then
  reasoningOptional?: boolean;
  supportsJson: boolean;
  multimodal: boolean;
  // Task-specific quality on a 1..10 scale. Editorial defaults, meant to be replaced
  // with evaluation results (see evaluationOverrides in routing config).
  quality: Record<TaskType, number>;
  fallbackPricing: { inputPerMTok: number; outputPerMTok: number };
  // Optional OpenRouter provider routing preferences (e.g. prefer Groq for speed)
  providerPreferences?: ProviderPreferences;
  // Set on OpenRouter's Auto Router: it picks the real model per prompt with these settings
  autoRouter?: AutoRouterSettings;
}

/** OpenRouter `provider` object: which servers may run the model, and in what order. */
export interface ProviderPreferences {
  order?: string[];
  allow_fallbacks?: boolean;
  // Try the fastest (or cheapest) server for the model first
  sort?: 'latency' | 'throughput' | 'price';
  // Skip servers above this price, in USD per 1M tokens
  max_price?: { prompt?: number; completion?: number };
}

export type AutoCostTier = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** The `auto-router` plugin settings sent with `openrouter/auto`. */
export interface AutoRouterSettings {
  costTier: AutoCostTier;
  allowedModels: string[];
  excludedModels: string[];
}

export interface RegisteredModel extends ModelSpec {
  pricing: ModelPricing;
  available: boolean;
}

// ---------- Layer 2 ----------

export interface FamilySelection {
  families: string[];
  reason: string;
}

// ---------- Layer 3 ----------

export interface CandidateModel {
  model: RegisteredModel;
  taskQuality: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
  pricingSource: PricingSource;
}

export interface VersionSelection {
  candidates: CandidateModel[];
  rejected: { id: string; reason: string }[];
}

// ---------- Layer 4 ----------

export type UserTier = 'guest' | 'free' | 'pro';

export interface WebSource {
  title: string;
  url: string;
}

export interface RoutingDecision {
  requestId: string;
  classification: PromptClassification;
  families: string[];
  candidates: CandidateModel[]; // eligible, ranked best-first
  selected: CandidateModel;
  fallbacks: CandidateModel[]; // ranked, used only on failure
  reason: string;
  budgetUsd: number;
  minQuality: number;
  withinPolicy: boolean;
  notice?: string; // user-facing limitation notice (e.g. budget-limited)
  maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort;
  // Stream the model's thinking to the UI. Only for complex requests, like Claude: simple
  // questions just show the answer.
  showThinking: boolean;
  // Answer with fresh results from the web (set by the chat service, not the router)
  webSearch?: boolean;
  // The question asks about several things ("laravel and nestjs"): let the model search each one
  webSearchMultiPart?: boolean;
  // No search was forced, but the model gets the search tool and decides itself (one search at most)
  webSearchOnDemand?: boolean;
  // Same id for every message of a chat: OpenRouter keeps the chat on the same model and server
  sessionId?: string;
  // Set when the model was chosen from the matched prompt types (not the family rules)
  promptTypes?: PromptTypeMatch;
  // The closest prompt types (pgvector), also when the family rules chose the model (none of the
  // types' models was eligible): recorded in the request log
  matchedPromptTypes?: PromptTypeMatch;
}

// ---------- Prompt types (pgvector) ----------

export interface MatchedPromptType {
  id: number;
  family: string;
  name: string;
  // Cosine similarity to the prompt (0..1)
  similarity: number;
}

export interface PromptTypeModelScore {
  modelId: string;
  // The matched types' percentages for this model, weighted by how close each type is (0..100)
  percent: number;
  // Price stored with the type (USD per 1M tokens)
  inputPerMTok: number;
  outputPerMTok: number;
}

export interface PromptTypeMatch {
  types: MatchedPromptType[];
  // Best first
  models: PromptTypeModelScore[];
}

export interface RouteRequest {
  requestId: string;
  messages: ClassifierMessage[];
  systemPromptTokens: number;
  userTier: UserTier;
  // A specific model the user pinned in the UI; routing still applies budget/capability checks
  pinnedModelId?: string;
  // Uploaded images in the request: only vision-capable models qualify
  requiresVision?: boolean;
  // Whether the latest message itself carries the files (false: they were sent earlier in the chat).
  // Only files sent now make the image / document prompt type lead the routing.
  filesInLatestMessage?: boolean;
  // Tokens the text of `messages` doesn't show (images, PDFs), for context and cost estimates
  extraInputTokens?: number;
  // The chat this message belongs to (or the request for guests)
  sessionId?: string;
}

// ---------- Execution / tracking ----------

export type ValidationOutcome = 'passed' | 'empty' | 'invalid_json' | 'truncated' | 'missing_code' | 'repetitive' | 'skipped';

export interface UsageRecord {
  inputTokens?: number;
  outputTokens?: number;
  providerCostUsd?: number;
  // Web searches the model ran through the search tool in this request
  webSearches?: number;
}

export type ProviderErrorKind = 'rate_limited' | 'model_unavailable' | 'context_length' | 'timeout' | 'auth' | 'server' | 'aborted' | 'unknown';
