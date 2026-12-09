import { MODEL_CATALOG } from '../config/model-catalog.js';
import { DOCUMENT_TYPE_ID, IMAGE_TEXT_TYPE_ID, PROMPT_TYPES, promptTypeText } from './prompt-type-catalog.js';

const byId = new Map(MODEL_CATALOG.map((m) => [m.id, m]));

describe('prompt type catalog', () => {
  it('has the 54 text prompt types, numbered 1 to 54', () => {
    expect(PROMPT_TYPES.map((t) => t.id)).toEqual(Array.from({ length: 54 }, (_, i) => i + 1));
    expect(new Set(PROMPT_TYPES.map((t) => `${t.family}/${t.name}`)).size).toBe(54);
    expect(new Set(PROMPT_TYPES.map((t) => t.family))).toEqual(
      new Set(['Interaction mode', 'Reasoning depth', 'Output format', 'Task type', 'Style / tone', 'Context-based']),
    );
  });

  it.each(PROMPT_TYPES.map((t) => [t.id, t.name, t] as const))('#%i %s: five catalog models, best first, adding up to 100%%', (_id, _name, t) => {
    expect(t.models).toHaveLength(5);
    expect(new Set(t.models.map((m) => m.id)).size).toBe(5);
    for (const m of t.models) expect(byId.has(m.id), `${m.id} is not in model-catalog.ts`).toBe(true);
    expect(t.models.reduce((sum, m) => sum + m.weight, 0)).toBe(100);
    const weights = t.models.map((m) => m.weight);
    expect(weights).toEqual([...weights].sort((a, b) => b - a));
    // Guests and simple requests may only use economy models
    expect(t.models.filter((m) => byId.get(m.id)!.tier === 'economy').length).toBeGreaterThanOrEqual(2);
    expect(t.examples.length).toBeGreaterThanOrEqual(2);
    expect(t.description.length).toBeGreaterThan(20);
  });

  it('lists only models that can read images for "Image + text" and puts the premium model first', () => {
    const type = PROMPT_TYPES.find((t) => t.id === IMAGE_TEXT_TYPE_ID)!;
    expect(type.name).toMatch(/Image \+ text/);
    expect(type.models.every((m) => byId.get(m.id)!.multimodal)).toBe(true);
    expect(type.models[0].id).toBe('anthropic/claude-sonnet-5.5');
    expect(byId.get(type.models[0].id)!.tier).toBe('premium');
  });

  it('keeps the ids the router adds for attached files', () => {
    expect(PROMPT_TYPES.find((t) => t.id === DOCUMENT_TYPE_ID)!.name).toMatch(/Document-based/);
  });

  it('embeds the name, description and examples', () => {
    const text = promptTypeText(PROMPT_TYPES[0]);
    expect(text).toContain(PROMPT_TYPES[0].name);
    expect(text).toContain(PROMPT_TYPES[0].description);
    for (const e of PROMPT_TYPES[0].examples) expect(text).toContain(e);
  });
});
