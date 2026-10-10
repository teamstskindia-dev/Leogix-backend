import { Inject, Injectable } from '@nestjs/common';
import { ROUTING_CONFIG, type RoutingConfig } from '../config/routing.config.js';
import type { FamilySelection, PromptClassification, RegisteredModel } from '../llm.types.js';

/**
 * Layer 2: decide which model FAMILIES may handle the request, from configurable task rules.
 * Pure function of the classification + registry; never calls an LLM.
 */
@Injectable()
export class FamilySelectorService {
  constructor(@Inject(ROUTING_CONFIG) private readonly config: RoutingConfig) {}

  private isCapable(model: RegisteredModel, c: PromptClassification) {
    if (!model.available) return false;
    if (c.multimodalRequired && !model.multimodal) return false;
    if (c.responseFormat === 'json' && !model.supportsJson) return false;
    return true;
  }

  select(c: PromptClassification, models: RegisteredModel[], pinnedModelId?: string): FamilySelection {
    if (pinnedModelId) {
      const pinned = models.find((m) => m.id === pinnedModelId);
      if (pinned) return { families: [pinned.family], reason: `user pinned ${pinned.id}` };
    }

    const preferred = this.config.familyRules[c.taskType];
    const capableFamilies = new Set(models.filter((m) => this.isCapable(m, c)).map((m) => m.family));
    const families = preferred.filter((f) => capableFamilies.has(f));

    if (families.length > 0) {
      return { families, reason: `task rule for ${c.taskType}` };
    }
    // No preferred family can do it (e.g. needs vision): widen to every capable family
    return {
      families: [...capableFamilies],
      reason: `no preferred family capable for ${c.taskType}; widened to all capable families`,
    };
  }
}
