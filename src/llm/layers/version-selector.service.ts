import { Inject, Injectable } from '@nestjs/common';
import { accuracyRaisesBar, COMPLEXITY_RANK, isFreeModel, ROUTING_CONFIG, TIER_RANK, type RoutingConfig } from '../config/routing.config.js';
import { ModelRegistryService } from '../model-registry.service.js';
import type {
  CandidateModel,
  ModelTier,
  PromptClassification,
  ReasoningEffort,
  RegisteredModel,
  UserTier,
  VersionSelection,
} from '../llm.types.js';

export function reasoningEffortFor(c: PromptClassification): ReasoningEffort {
  // Greetings / small talk: thinking only adds seconds of delay and tokens
  if (c.taskType === 'casual') return 'none';
  // Simple, non-reasoning questions: answer directly instead of thinking first (much faster)
  if (c.complexity === 'low' && !c.reasoningRequired) return 'none';
  // Harder requests get real thinking time, like Claude / ChatGPT
  if (c.complexity === 'high') return 'high';
  if (c.complexity === 'medium') return 'medium';
  return 'low';
}

/**
 * Layer 3: pick concrete OpenRouter model ids from the shortlisted families, drop the ones
 * that cannot satisfy the request, and attach cost estimates. Never generates answers.
 */
@Injectable()
export class VersionSelectorService {
  constructor(
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
    private readonly registry: ModelRegistryService,
  ) {}

  reasoningEffort(c: PromptClassification): ReasoningEffort {
    return reasoningEffortFor(c);
  }

  /** Highest tier this request may use: complexity decides, the user's plan caps it. */
  tierCeiling(c: PromptClassification, userTier: UserTier, pinned: boolean): ModelTier {
    const planMax = this.config.userTiers[userTier].maxModelTier;
    if (pinned) return planMax;
    let rank = TIER_RANK[this.config.complexityTierCeiling[c.complexity]];
    if (accuracyRaisesBar(c)) rank = Math.min(rank + 1, TIER_RANK.premium);
    // Pro: one level up (simple requests may use standard models, harder ones premium)
    if (userTier === 'pro') rank = Math.min(rank + 1, TIER_RANK.premium);
    rank = Math.min(rank, TIER_RANK[planMax]);
    return (Object.keys(TIER_RANK) as ModelTier[]).find((t) => TIER_RANK[t] === rank)!;
  }

  estimate(model: RegisteredModel, c: PromptClassification): Omit<CandidateModel, 'model' | 'taskQuality'> {
    const outputTokens = Math.round(
      c.estimatedOutputTokens * (model.reasoning ? this.config.reasoningOverhead[this.reasoningEffort(c)] : 1),
    );
    const price = this.registry.effectivePricing(model);
    return {
      estimatedInputTokens: c.estimatedInputTokens,
      estimatedOutputTokens: outputTokens,
      estimatedCostUsd: (c.estimatedInputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1e6,
      pricingSource: model.pricing.source,
    };
  }

  select(
    c: PromptClassification,
    families: string[],
    models: RegisteredModel[],
    userTier: UserTier,
    pinnedModelId?: string,
    // Replaces the plan / complexity ceiling (the prompt types' best model on every plan)
    ceilingOverride?: ModelTier,
  ): VersionSelection {
    const ceiling = ceilingOverride ?? this.tierCeiling(c, userTier, !!pinnedModelId);
    const candidates: CandidateModel[] = [];
    const rejected: { id: string; reason: string }[] = [];

    for (const model of models) {
      if (!families.includes(model.family)) continue;
      if (pinnedModelId && model.id !== pinnedModelId) continue;

      const est = this.estimate(model, c);
      const neededContext = (c.estimatedInputTokens + est.estimatedOutputTokens) * this.config.contextSafetyFactor;

      let reason: string | null = null;
      if (!model.available) reason = 'unavailable or disabled';
      else if (TIER_RANK[model.tier] > TIER_RANK[ceiling]) reason = `tier ${model.tier} above allowed ${ceiling}`;
      else if (neededContext > model.contextWindow) reason = `context ${model.contextWindow} < needed ${Math.ceil(neededContext)}`;
      else if (c.responseFormat === 'json' && !model.supportsJson) reason = 'no JSON support';
      else if (c.multimodalRequired && !model.multimodal) reason = 'no multimodal support';
      else if (isFreeModel(model.id) && !this.config.freeMode && !this.config.freeModels.enabled) {
        reason = 'free models are turned off (ROUTER_USE_FREE_MODELS)';
      } else if (isFreeModel(model.id) && this.config.freeModels.enabled && !pinnedModelId && COMPLEXITY_RANK[c.complexity] > COMPLEXITY_RANK[this.config.freeModels.maxComplexity]) {
        // Free models are slower and rate-limited: used for simple requests, paid models for harder ones
        reason = `free models only for ${this.config.freeModels.maxComplexity}-complexity requests`;
      }

      if (reason) {
        rejected.push({ id: model.id, reason });
        continue;
      }
      candidates.push({ model, taskQuality: model.quality[c.taskType], ...est });
    }

    return { candidates, rejected };
  }
}
