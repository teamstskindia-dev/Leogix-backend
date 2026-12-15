import { Inject, Injectable, Optional } from '@nestjs/common';
import { ModelRegistryService } from './model-registry.service.js';
import { PromptTypeService } from './prompt-types/prompt-type.service.js';
import { estimateTokens, PromptClassifierService } from './layers/prompt-classifier.service.js';
import { FamilySelectorService } from './layers/family-selector.service.js';
import { VersionSelectorService } from './layers/version-selector.service.js';
import { CostOptimizerService, RoutingError, type CostSelection } from './layers/cost-optimizer.service.js';
import { COMPLEXITY_RANK, ROUTING_CONFIG, TIER_RANK, type RoutingConfig } from './config/routing.config.js';
import { TASK_TYPES } from './llm.types.js';
import type {
  CandidateModel,
  PromptClassification,
  PromptTypeMatch,
  RegisteredModel,
  RouteRequest,
  RoutingDecision,
  UserTier,
} from './llm.types.js';

// Prompts shorter than this are matched to prompt types together with the previous user message
const SHORT_PROMPT_TOKENS = 12;

/**
 * Runs the four routing layers in order and returns the decision. The answer itself is
 * generated afterwards by LlmGatewayService, with exactly one model on the normal path.
 *
 * Prompt types (first choice): the prompt is matched to the closest text prompt types with
 * pgvector, and the model with the highest percentage for them answers, as long as the user's
 * plan, the request's complexity, its needs and the budget allow it (layers 1, 3 and 4 still
 * apply). No type close enough, or none of its models eligible: the layers below decide.
 *
 * Hybrid (default): simple requests use the four layers' pick (cheapest good model). Medium and
 * harder ones go to OpenRouter's `openrouter/auto`, which picks the model per prompt; the four
 * layers still run and their choice is the fallback.
 */
@Injectable()
export class LlmRouterService {
  constructor(
    private readonly registry: ModelRegistryService,
    private readonly classifier: PromptClassifierService,
    private readonly familySelector: FamilySelectorService,
    private readonly versionSelector: VersionSelectorService,
    private readonly costOptimizer: CostOptimizerService,
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
    // Without it (tests, or no database), only the four layers route
    @Optional() private readonly promptTypes?: PromptTypeService,
  ) {}

  async route(req: RouteRequest): Promise<RoutingDecision> {
    const models = this.registry.getModels();
    const pinned = req.pinnedModelId ? models.find((m) => m.id === req.pinnedModelId) : undefined;
    if (req.pinnedModelId && !pinned) {
      throw new RoutingError('no_eligible_model', 'The selected model is not available.');
    }

    // Layer 1: what kind of request is this? At the same time, the closest prompt types (pgvector)
    const userTurns = req.messages.filter((m) => m.role === 'user');
    const latest = userTurns.at(-1)?.content ?? '';
    // A short reply ("yes", "haan", "make it shorter") means nothing on its own: matched together
    // with the request it continues
    const previous = userTurns.at(-2)?.content;
    const prompt = previous && estimateTokens(latest) < SHORT_PROMPT_TOKENS ? `${previous.slice(-1500)}\n${latest}` : latest;
    const [classification, typeMatch] = await Promise.all([
      this.classifier.classify({ messages: req.messages, systemPromptTokens: req.systemPromptTokens }, req.requestId),
      // A model the user pinned is used as is
      pinned || !this.promptTypes
        ? Promise.resolve(null)
        : this.promptTypes
            .match(prompt, fileHints(req), req.requestId)
            .catch(() => null),
    ]);
    if (req.requiresVision) classification.multimodalRequired = true;
    if (req.extraInputTokens) {
      classification.estimatedInputTokens += req.extraInputTokens;
      const t = classification.estimatedInputTokens;
      classification.contextRequirement = t > 64_000 ? 'large' : t > 8_000 ? 'medium' : 'small';
    }

    // Prompt types: their models, by percentage, take the place of the family rules and quality
    // scores (and of the Auto Router). Plan, complexity, context and budget checks still apply.
    if (typeMatch) {
      const byType = this.routeByPromptTypes(req, classification, models, typeMatch);
      if (byType) return byType;
    }

    // Layer 2: which model families may handle it?
    const familySelection = this.familySelector.select(classification, models, pinned?.id);

    // Layer 3: which concrete versions qualify, and what would each cost?
    const visionBest = req.requiresVision && !pinned && !this.config.freeMode && this.config.promptTypes.bestModel;
    const versions = this.versionSelector.select(
      classification,
      familySelection.families,
      models,
      req.userTier,
      pinned?.id,
      visionBest ? 'premium' : undefined,
    );
    if (pinned && versions.candidates.length === 0) {
      const why = versions.rejected.find((r) => r.id === pinned.id)?.reason ?? 'not eligible';
      throw new RoutingError(
        'no_eligible_model',
        why.startsWith('tier')
          ? `${pinned.displayName} is not included in your plan.`
          : `${pinned.displayName} can't handle this request (${why}).`,
      );
    }

    // Layer 4: cheapest candidate that meets quality + budget. With the Auto Router in front,
    // Leo's own pick is only the backup, so a request it can't place still goes ahead.
    const useAuto = this.shouldUseAuto(req, classification, !!pinned);
    let cost: CostSelection | undefined;
    try {
      cost = this.costOptimizer.select(classification, versions.candidates, req.userTier, !!pinned);
    } catch (err) {
      if (!useAuto || !(err instanceof RoutingError)) throw err;
    }

    const visionRanked =
      visionBest && versions.candidates.length > 0
        ? versions.candidates
            .filter((x) => x.estimatedCostUsd <= this.config.promptTypes.maxCostUsd)
            .sort(
              (a, b) =>
                b.taskQuality - a.taskQuality ||
                TIER_RANK[b.model.tier] - TIER_RANK[a.model.tier] ||
                b.model.reliability - a.model.reliability ||
                a.estimatedCostUsd - b.estimatedCostUsd,
            )
        : [];
    const own = visionRanked.length > 0 ? visionRanked : cost ? [cost.selected, ...cost.fallbacks] : [];
    const selected = useAuto ? this.autoCandidate(classification, req.userTier, own[0]) : own[0]!;
    const fallbacks = useAuto ? own : visionRanked.length > 0 ? visionRanked.slice(1) : cost!.fallbacks;
    const candidates = useAuto ? [selected, ...own] : visionRanked.length > 0 ? visionRanked : cost!.ranked;
    const tier = this.autoCostTier(classification, req.userTier);

    return {
      requestId: req.requestId,
      classification,
      families: familySelection.families,
      candidates,
      selected,
      fallbacks,
      reason: useAuto
        ? `openrouter/auto (cost tier ${tier}); fallback: ${cost ? `${familySelection.reason}; ${cost.reason}` : 'none'}`
        : visionRanked.length > 0
          ? `${familySelection.reason}; image + text high model: ${selected.model.id}`
          : `${familySelection.reason}; ${cost!.reason}`,
      budgetUsd: visionRanked.length > 0 ? this.config.promptTypes.maxCostUsd : (cost?.budgetUsd ?? this.config.userTiers[req.userTier].maxRequestCostUsd),
      minQuality: cost?.minQuality ?? 0,
      withinPolicy: visionRanked.length > 0 ? true : (cost?.withinPolicy ?? true),
      notice: visionRanked.length > 0 ? undefined : cost?.notice,
      maxOutputTokens: this.costOptimizer.maxOutputTokens(selected, classification),
      reasoningEffort: this.versionSelector.reasoningEffort(classification),
      // Every answer but small talk thinks at "high": the "Thinking" block shows that progress
      // instead of a long blank wait
      showThinking: this.versionSelector.reasoningEffort(classification) !== 'none',
      sessionId: req.sessionId,
      ...(typeMatch ? { matchedPromptTypes: typeMatch } : {}),
    };
  }

  /**
   * The matched prompt types' models that this request may use (Layer 3: plan tier for its
   * complexity, context window, images, JSON), the highest percentage first (Layer 4: budget).
   * Undefined when none of them qualifies, so the family rules decide instead.
   */
  private routeByPromptTypes(
    req: RouteRequest,
    c: PromptClassification,
    models: RegisteredModel[],
    match: PromptTypeMatch,
  ): RoutingDecision | undefined {
    const percents = new Map(match.models.map((m) => [m.modelId, m.percent]));
    const pool = models.filter((m) => percents.has(m.id));
    if (pool.length === 0) return undefined;
    // Best model mode: the types' #1 model on every plan and for every complexity, within a safety
    // cap; only what the request needs (images, context, JSON) can still rule a model out
    const best = this.config.promptTypes.bestModel;
    const versions = this.versionSelector.select(c, [...new Set(pool.map((m) => m.family))], pool, req.userTier, undefined, best ? 'premium' : undefined);
    // Never a model that is weak at this task, not even as the backup (a Sudoku once fell back to
    // the weakest maths model and came back wrong)
    const capable = versions.candidates.filter((x) => x.taskQuality >= this.config.promptTypes.minTaskQuality);
    const cost = this.costOptimizer.selectByWeight(c, capable, percents, req.userTier, best ? this.config.promptTypes.maxCostUsd : undefined);
    if (!cost) return undefined;
    const types = match.types.map((t) => `#${t.id} ${t.name} (${t.similarity.toFixed(2)})`).join(', ');
    return {
      requestId: req.requestId,
      classification: c,
      families: [...new Set(cost.ranked.map((x) => x.model.family))],
      candidates: cost.ranked,
      selected: cost.selected,
      fallbacks: cost.fallbacks,
      reason: `prompt types: ${types}; ${cost.reason}`,
      budgetUsd: cost.budgetUsd,
      minQuality: cost.minQuality,
      withinPolicy: cost.withinPolicy,
      maxOutputTokens: this.costOptimizer.maxOutputTokens(cost.selected, c),
      reasoningEffort: this.versionSelector.reasoningEffort(c),
      showThinking: this.versionSelector.reasoningEffort(c) !== 'none',
      sessionId: req.sessionId,
      promptTypes: match,
      matchedPromptTypes: match,
    };
  }

  /**
   * Where the Auto Router helps and where Leo's own layers are better:
   *  - simple requests (greetings, short questions): Leo's cheapest good model answers fast;
   *    the Auto Router's bands would pay more and add seconds for no better answer
   *  - images and PDFs: Leo's layers only pick models that can read them (the Auto Router may
   *    pick one that can't, which costs a failed attempt before the fallback)
   *  - after it failed, it is skipped for a minute, like any model
   */
  private shouldUseAuto(req: RouteRequest, c: PromptClassification, pinned: boolean) {
    const auto = this.config.autoRouter;
    if (!auto.enabled || pinned || this.registry.isCoolingDown(auto.model)) return false;
    if (req.requiresVision || req.extraInputTokens) return false;
    return COMPLEXITY_RANK[c.complexity] >= COMPLEXITY_RANK[auto.minComplexity];
  }

  /** The plan's band: the stronger one only for high-complexity requests. */
  private autoCostTier(c: PromptClassification, userTier: UserTier) {
    const tiers = this.config.autoRouter.costTier[userTier];
    return c.complexity === 'high' ? tiers.complex : tiers.standard;
  }

  /**
   * OpenRouter's Auto Router as a routing candidate. It handles any task, images and files, and
   * bills the price of the model it picks; the plan decides the cost band and the price cap.
   */
  private autoCandidate(c: PromptClassification, userTier: UserTier, own?: CandidateModel): CandidateModel {
    const auto = this.config.autoRouter;
    const cap = auto.maxOutputPricePerMTok[userTier];
    const model: RegisteredModel = {
      id: auto.model,
      family: 'auto',
      displayName: 'Auto Router',
      tier: 'premium',
      enabled: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      latency: 'medium',
      reliability: 0.99,
      // The picked model may think; it can't always be switched off, so 'none' becomes 'low'
      reasoning: true,
      reasoningAlwaysOn: true,
      supportsJson: true,
      multimodal: true,
      quality: Object.fromEntries(TASK_TYPES.map((t) => [t, 10])) as RegisteredModel['quality'],
      fallbackPricing: { inputPerMTok: 0, outputPerMTok: 0 },
      // The real price is only known once a model is picked: the provider reports it per answer
      pricing: { inputPerMTok: 0, outputPerMTok: 0, source: 'fallback' },
      available: true,
      providerPreferences: {
        ...(auto.providerSort ? { sort: auto.providerSort } : {}),
        ...(cap > 0 ? { max_price: { completion: cap } } : {}),
      },
      autoRouter: { costTier: this.autoCostTier(c, userTier), allowedModels: auto.allowedModels, excludedModels: auto.excludedModels },
    };
    return {
      model,
      taskQuality: 10,
      estimatedInputTokens: c.estimatedInputTokens,
      estimatedOutputTokens: own?.estimatedOutputTokens ?? c.estimatedOutputTokens,
      // Estimate only: what Leo's own pick would cost
      estimatedCostUsd: own?.estimatedCostUsd ?? 0,
      pricingSource: 'fallback',
    };
  }
}

/**
 * Which prompt types the attached files force: Image + text for pictures, Document for documents,
 * only when they come with the latest message. A picture sent earlier still needs a vision model
 * (multimodalRequired), but "what is the capital of france" after it is not an image question
 * (every follow-up after a photo was routed as Image + text, Dec 2026).
 */
export function fileHints(req: Pick<RouteRequest, 'requiresVision' | 'extraInputTokens' | 'filesInLatestMessage'>): {
  vision: boolean;
  documents: boolean;
} {
  if (req.filesInLatestMessage === false) return { vision: false, documents: false };
  return { vision: !!req.requiresVision, documents: !!req.extraInputTokens && !req.requiresVision };
}
