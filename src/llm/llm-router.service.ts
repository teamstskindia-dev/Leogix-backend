import { Inject, Injectable } from '@nestjs/common';
import { ModelRegistryService } from './model-registry.service.js';
import { PromptClassifierService } from './layers/prompt-classifier.service.js';
import { FamilySelectorService } from './layers/family-selector.service.js';
import { VersionSelectorService } from './layers/version-selector.service.js';
import { CostOptimizerService, RoutingError, type CostSelection } from './layers/cost-optimizer.service.js';
import { COMPLEXITY_RANK, ROUTING_CONFIG, type RoutingConfig } from './config/routing.config.js';
import { TASK_TYPES } from './llm.types.js';
import type { CandidateModel, PromptClassification, RegisteredModel, RouteRequest, RoutingDecision, UserTier } from './llm.types.js';

/**
 * Runs the four routing layers in order and returns the decision. The answer itself is
 * generated afterwards by LlmGatewayService, with exactly one model on the normal path.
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
  ) {}

  async route(req: RouteRequest): Promise<RoutingDecision> {
    const models = this.registry.getModels();
    const pinned = req.pinnedModelId ? models.find((m) => m.id === req.pinnedModelId) : undefined;
    if (req.pinnedModelId && !pinned) {
      throw new RoutingError('no_eligible_model', 'The selected model is not available.');
    }

    // Layer 1: what kind of request is this?
    const classification = await this.classifier.classify(
      { messages: req.messages, systemPromptTokens: req.systemPromptTokens },
      req.requestId,
    );
    if (req.requiresVision) classification.multimodalRequired = true;
    if (req.extraInputTokens) {
      classification.estimatedInputTokens += req.extraInputTokens;
      const t = classification.estimatedInputTokens;
      classification.contextRequirement = t > 64_000 ? 'large' : t > 8_000 ? 'medium' : 'small';
    }

    // Layer 2: which model families may handle it?
    const familySelection = this.familySelector.select(classification, models, pinned?.id);

    // Layer 3: which concrete versions qualify, and what would each cost?
    const versions = this.versionSelector.select(
      classification,
      familySelection.families,
      models,
      req.userTier,
      pinned?.id,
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

    const own = cost ? [cost.selected, ...cost.fallbacks] : [];
    const selected = useAuto ? this.autoCandidate(classification, req.userTier, cost?.selected) : cost!.selected;
    const tier = this.autoCostTier(classification, req.userTier);

    return {
      requestId: req.requestId,
      classification,
      families: familySelection.families,
      candidates: useAuto ? [selected, ...own] : cost!.ranked,
      selected,
      fallbacks: useAuto ? own : cost!.fallbacks,
      reason: useAuto
        ? `openrouter/auto (cost tier ${tier}); fallback: ${cost ? `${familySelection.reason}; ${cost.reason}` : 'none'}`
        : `${familySelection.reason}; ${cost!.reason}`,
      budgetUsd: cost?.budgetUsd ?? this.config.userTiers[req.userTier].maxRequestCostUsd,
      minQuality: cost?.minQuality ?? 0,
      withinPolicy: cost?.withinPolicy ?? true,
      notice: cost?.notice,
      maxOutputTokens: this.costOptimizer.maxOutputTokens(selected, classification),
      reasoningEffort: this.versionSelector.reasoningEffort(classification),
      // Like Claude / ChatGPT: simple questions (even small logic or maths ones) show a typing
      // indicator; the "Thinking" block only appears for medium and hard ones
      showThinking: classification.complexity !== 'low',
      sessionId: req.sessionId,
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
