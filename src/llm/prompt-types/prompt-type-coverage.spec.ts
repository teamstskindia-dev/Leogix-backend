// Every prompt type in the catalog, routed by the real router for each plan: does one of the
// type's own five models answer? The pgvector search is faked with the type's catalog entry (no
// embedding or model calls).
import { LlmRouterService } from '../llm-router.service.js';
import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from '../routing-fixtures.spec.js';
import type { PromptTypeMatch, UserTier } from '../llm.types.js';
import type { PromptTypeService } from './prompt-type.service.js';
import { PROMPT_TYPES } from './prompt-type-catalog.js';

const TIERS: UserTier[] = ['guest', 'free', 'pro'];

async function routeAll() {
  const results: { id: number; name: string; tier: UserTier; prompt: string; selected: string; byType: boolean; own: boolean; reason: string }[] = [];
  for (const t of PROMPT_TYPES) {
    const match: PromptTypeMatch = {
      types: [{ id: t.id, family: t.family, name: t.name, similarity: 0.4 }],
      models: t.models.map((m) => ({ modelId: m.id, percent: m.weight, inputPerMTok: 1, outputPerMTok: 2 })),
    };
    const stack = makeRoutingStack({});
    const router = new LlmRouterService(stack.registry, stack.classifier, stack.families, stack.versions, stack.optimizer, stack.config, {
      match: vi.fn().mockResolvedValue(match),
    } as unknown as PromptTypeService);
    for (const tier of TIERS) {
      for (const prompt of t.examples.slice(0, 2)) {
        const d = await router.route({ requestId: 'r', messages: [userMsg(prompt)], systemPromptTokens: SYSTEM_TOKENS, userTier: tier });
        results.push({
          id: t.id,
          name: t.name,
          tier,
          prompt,
          selected: d.selected.model.id,
          byType: !!d.promptTypes,
          own: t.models.some((m) => m.id === d.selected.model.id),
          reason: d.reason,
        });
      }
    }
  }
  return results;
}

describe('prompt type coverage', () => {
  it('every type, for every plan, is answered by one of its own five models', async () => {
    const results = await routeAll();
    // 54 types x 3 plans x 2 example prompts
    expect(results.length).toBeGreaterThanOrEqual(PROMPT_TYPES.length * TIERS.length);
    const misses = results.filter((r) => !r.byType || !r.own);
    if (misses.length) {
      console.log(
        `${misses.length} of ${results.length} routes fell back to the task rules:\n` +
          misses.map((m) => `#${m.id} ${m.name} [${m.tier}] "${m.prompt.slice(0, 50)}" -> ${m.selected} | ${m.reason.slice(0, 160)}`).join('\n'),
      );
    }
    expect(misses).toEqual([]);
  });
});
