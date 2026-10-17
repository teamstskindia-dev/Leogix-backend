import { makeRoutingStack, SYSTEM_TOKENS, userMsg } from './routing-fixtures.spec.js';
import type { UserTier } from './llm.types.js';

const route = (stack: ReturnType<typeof makeRoutingStack>, text: string, userTier: UserTier) =>
  stack.router.route({ requestId: 'r', messages: [userMsg(text)], systemPromptTokens: SYSTEM_TOKENS, userTier });

describe('Balanced strategy (testing-phase default for guests and logged-in users)', () => {
  it.each(['Write a leave email to my manager', 'Explain how UPI works step by step with examples', 'Write a React component for a todo list'])(
    'picks a stronger model only when it costs at most 3x the cheapest good one: %s',
    async (text) => {
      const balanced = await route(makeRoutingStack(), text, 'free');
      const cheapest = await route(makeRoutingStack({ ROUTER_STRATEGY_FREE: 'cheapest' }), text, 'free');
      expect(balanced.selected.taskQuality).toBeGreaterThanOrEqual(cheapest.selected.taskQuality);
      const cap = Math.max(cheapest.selected.estimatedCostUsd * 3, cheapest.selected.estimatedCostUsd + 0.0002);
      expect(balanced.selected.estimatedCostUsd).toBeLessThanOrEqual(cap + 1e-12);
    },
  );

  it('treats guests and logged-in users alike while testing (good models, no premium)', async () => {
    const guest = await route(makeRoutingStack(), 'Explain how UPI works step by step with examples', 'guest');
    expect(guest.selected.taskQuality).toBeGreaterThanOrEqual(8);
    expect(guest.selected.model.tier).not.toBe('premium');
  });
});
