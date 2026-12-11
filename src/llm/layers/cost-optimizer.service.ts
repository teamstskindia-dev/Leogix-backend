import { Inject, Injectable } from '@nestjs/common';
import { accuracyRaisesBar, isFreeModel, ROUTING_CONFIG, type RoutingConfig, type RoutingStrategy } from '../config/routing.config.js';

// balanced strategy: how much more than the cheapest good-enough model a better one may cost
const BALANCED_FACTOR = 3;
import type { CandidateModel, LatencyClass, PromptClassification, UserTier } from '../llm.types.js';
import { reasoningEffortFor } from './version-selector.service.js';

const LATENCY_RANK: Record<LatencyClass, number> = { fast: 0, medium: 1, slow: 2 };
// Candidates within this much of the cheapest price are treated as "same cost", so the
// better model wins instead of one that is a fraction of a cent cheaper.
const NEAR_CHEAPEST = 1.1;
// Lowest task quality (1-10) a backup below the quality bar may have
const MIN_BACKUP_QUALITY = 6;

export class RoutingError extends Error {
  constructor(
    readonly kind: 'no_eligible_model' | 'over_budget',
    message: string,
  ) {
    super(message);
  }
}

export interface CostSelection {
  selected: CandidateModel;
  fallbacks: CandidateModel[];
  ranked: CandidateModel[];
  reason: string;
  budgetUsd: number;
  minQuality: number;
  withinPolicy: boolean;
  notice?: string;
}

/**
 * Layer 4: choose the cheapest candidate that meets the quality bar and the budget.
 * Price alone never wins: a model must clear the task's minimum quality first.
 */
/**
 * A free model first is fine (it costs $0), but free endpoints hit rate limits: make sure the
 * first backup is a paid model so a 429 never leaves the user without an answer.
 */
function withPaidBackup(ranked: CandidateModel[]): CandidateModel[] {
  if (ranked.length < 2 || !isFreeModel(ranked[0].model.id)) return ranked;
  const paid = ranked.findIndex((c, i) => i > 0 && !isFreeModel(c.model.id));
  if (paid <= 1) return ranked;
  return [ranked[0], ranked[paid], ...ranked.slice(1).filter((_, i) => i + 1 !== paid)];
}

@Injectable()
export class CostOptimizerService {
  constructor(@Inject(ROUTING_CONFIG) private readonly config: RoutingConfig) {}

  minQuality(c: PromptClassification): number {
    const base = this.config.minQuality[c.complexity];
    return Math.min(10, base + (accuracyRaisesBar(c) ? this.config.highAccuracyBonus : 0));
  }

  /** Cheapest first; near-ties broken by quality, then reliability, then latency. */
  private rank(pool: CandidateModel[], strategy: RoutingStrategy = 'cheapest'): CandidateModel[] {
    const better = (a: CandidateModel, b: CandidateModel) =>
      b.taskQuality - a.taskQuality ||
      b.model.reliability - a.model.reliability ||
      LATENCY_RANK[a.model.latency] - LATENCY_RANK[b.model.latency] ||
      a.estimatedCostUsd - b.estimatedCostUsd;
    // best: the strongest model the budget allows (ties go to the cheaper one)
    if (strategy === 'best') return withPaidBackup([...pool].sort(better));
    const byCost = [...pool].sort((a, b) => a.estimatedCostUsd - b.estimatedCostUsd);
    if (byCost.length === 0) return byCost;
    const cheapest = byCost[0].estimatedCostUsd;
    // balanced: the strongest model costing at most BALANCED_FACTOR x the cheapest good-enough one
    if (strategy === 'balanced') {
      const ceiling = Math.max(cheapest * BALANCED_FACTOR, cheapest + 0.0002);
      const near = byCost.filter((c) => c.estimatedCostUsd <= ceiling + 1e-12).sort(better);
      return withPaidBackup([...near, ...byCost.filter((c) => !near.includes(c))]);
    }
    const near = byCost.filter((c) => c.estimatedCostUsd <= cheapest * NEAR_CHEAPEST + 1e-9).sort(better);
    const rest = byCost.filter((c) => !near.includes(c));
    return withPaidBackup([...near, ...rest]);
  }

  /**
   * Prompt-type routing: among the eligible models (plan, complexity, context already checked),
   * the one with the highest percentage for the matched types, within the plan's per-request
   * budget; equal percentages go to the cheaper one. Null when none is affordable.
   */
  selectByWeight(
    c: PromptClassification,
    candidates: CandidateModel[],
    percents: Map<string, number>,
    userTier: UserTier,
    // Replaces the plan's budget (the prompt types' best model: a safety cap instead)
    budgetOverrideUsd?: number,
  ): CostSelection | null {
    const budgetUsd = budgetOverrideUsd ?? this.config.userTiers[userTier].maxRequestCostUsd;
    const pct = (x: CandidateModel) => percents.get(x.model.id) ?? 0;
    const ranked = withPaidBackup(
      candidates
        .filter((x) => x.estimatedCostUsd <= budgetUsd)
        .sort((a, b) => pct(b) - pct(a) || a.estimatedCostUsd - b.estimatedCostUsd),
    );
    if (ranked.length === 0) return null;
    const [selected, ...fallbacks] = ranked;
    return {
      selected,
      fallbacks,
      ranked,
      budgetUsd,
      minQuality: 0,
      withinPolicy: true,
      reason:
        `${c.taskType}/${c.complexity}: ${pct(selected)}% for the matched prompt types, highest of ${ranked.length} eligible model(s)` +
        ` within $${budgetUsd} budget (est $${selected.estimatedCostUsd.toFixed(6)})`,
    };
  }

  maxOutputTokens(candidate: CandidateModel, c: PromptClassification): number {
    // Generous headroom over the answer estimate so replies are not cut off, but bounded for cost.
    // Thinking models also get a reasoning allowance, since their thinking counts against max_tokens.
    // (It's only a ceiling: billing counts the tokens actually written, so a roomy floor costs
    // nothing extra but stops plans, lists and news summaries from being cut mid-sentence.)
    // (4096: long Hinglish/Hindi answers with tables use far more tokens than the estimate suggests)
    const answer = Math.max(4096, Math.ceil(c.estimatedOutputTokens * 4));
    const thinking = candidate.model.reasoning ? this.config.reasoningTokenBudget[reasoningEffortFor(c)] : 0;
    const cap = this.config.maxOutputTokensCap * (candidate.model.reasoning ? 2 : 1);
    return Math.min(answer + thinking, cap, candidate.model.maxOutputTokens);
  }

  select(c: PromptClassification, candidates: CandidateModel[], userTier: UserTier, pinned: boolean): CostSelection {
    const budgetUsd = this.config.userTiers[userTier].maxRequestCostUsd;
    const minQuality = pinned ? 0 : this.minQuality(c);

    if (candidates.length === 0) {
      throw new RoutingError('no_eligible_model', 'No available model can handle this request right now.');
    }

    const qualified = candidates.filter((x) => x.taskQuality >= minQuality);
    // Small talk and simple questions: the cheapest good model, on every plan (before, a quality
    // tie was settled by reliability, which always picked the pricier Claude Haiku for "hi")
    const simple = c.complexity === 'low' && this.config.cheapestForSimple.includes(c.taskType);
    const affordableQualified = this.rank(
      qualified.filter((x) => x.estimatedCostUsd <= budgetUsd),
      pinned || simple ? 'cheapest' : this.config.userTiers[userTier].strategy,
    );

    if (affordableQualified.length > 0) {
      const [selected, ...qualifiedBackups] = affordableQualified;
      // Only one model clears the bar (e.g. maths on a photo): the best affordable one below it is
      // the backup, so a failure of the first still gets the user an answer
      const fallbacks = qualifiedBackups.length
        ? qualifiedBackups
        : candidates
            // Never one that is weak at this task (a puzzle answered by the weakest maths model)
            .filter((x) => x !== selected && x.estimatedCostUsd <= budgetUsd && x.taskQuality >= MIN_BACKUP_QUALITY)
            .sort((a, b) => b.taskQuality - a.taskQuality || a.estimatedCostUsd - b.estimatedCostUsd)
            .slice(0, 1);
      return {
        selected,
        fallbacks,
        ranked: affordableQualified,
        budgetUsd,
        minQuality,
        withinPolicy: true,
        reason:
          `${c.taskType}/${c.complexity}: ${pinned ? 'pinned model' : `cheapest of ${affordableQualified.length} candidate(s) with quality ≥ ${minQuality}`}` +
          ` within $${budgetUsd} budget (est $${selected.estimatedCostUsd.toFixed(6)}, quality ${selected.taskQuality})`,
      };
    }

    // Nothing meets both quality and budget: apply the configured policy, never exceed the budget silently
    const affordable = candidates.filter((x) => x.estimatedCostUsd <= budgetUsd);
    if (this.config.overBudgetPolicy === 'reject' || affordable.length === 0) {
      throw new RoutingError(
        'over_budget',
        affordable.length === 0
          ? 'This request is too large for your current plan. Try a shorter message or upgrade your plan.'
          : 'No model within your plan meets the quality needed for this request.',
      );
    }

    const bestAffordable = [...affordable].sort(
      (a, b) => b.taskQuality - a.taskQuality || a.estimatedCostUsd - b.estimatedCostUsd,
    );
    const [selected, ...fallbacks] = bestAffordable;
    return {
      selected,
      fallbacks,
      ranked: bestAffordable,
      budgetUsd,
      minQuality,
      withinPolicy: false,
      // No user-facing notice: the answer simply comes from the best model available. Why it was
      // chosen stays in the logs (selectionReason / withinPolicy=false).
      reason: `${c.taskType}/${c.complexity}: no candidate met quality ${minQuality} within $${budgetUsd}; policy best_affordable_with_notice chose quality ${selected.taskQuality}`,
    };
  }
}
