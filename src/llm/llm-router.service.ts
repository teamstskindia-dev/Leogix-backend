import { Injectable } from '@nestjs/common';
import { ModelRegistryService } from './model-registry.service.js';
import { PromptClassifierService } from './layers/prompt-classifier.service.js';
import { FamilySelectorService } from './layers/family-selector.service.js';
import { VersionSelectorService } from './layers/version-selector.service.js';
import { CostOptimizerService, RoutingError } from './layers/cost-optimizer.service.js';
import type { RouteRequest, RoutingDecision } from './llm.types.js';

/**
 * Runs the four routing layers in order and returns the decision. The answer itself is
 * generated afterwards by LlmGatewayService, with exactly one model on the normal path.
 */
@Injectable()
export class LlmRouterService {
  constructor(
    private readonly registry: ModelRegistryService,
    private readonly classifier: PromptClassifierService,
    private readonly familySelector: FamilySelectorService,
    private readonly versionSelector: VersionSelectorService,
    private readonly costOptimizer: CostOptimizerService,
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

    // Layer 4: cheapest candidate that meets quality + budget
    const cost = this.costOptimizer.select(classification, versions.candidates, req.userTier, !!pinned);

    return {
      requestId: req.requestId,
      classification,
      families: familySelection.families,
      candidates: cost.ranked,
      selected: cost.selected,
      fallbacks: cost.fallbacks,
      reason: `${familySelection.reason}; ${cost.reason}`,
      budgetUsd: cost.budgetUsd,
      minQuality: cost.minQuality,
      withinPolicy: cost.withinPolicy,
      notice: cost.notice,
      maxOutputTokens: this.costOptimizer.maxOutputTokens(cost.selected, classification),
      reasoningEffort: this.versionSelector.reasoningEffort(classification),
      showThinking: classification.complexity !== 'low' || classification.reasoningRequired,
    };
  }
}
