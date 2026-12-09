import { ALL_IMAGE_MODELS, IMAGE_MODEL_BY_ID, IMAGE_STYLES } from '../image-models.js';
import {
  BENCHMARK_COLUMNS,
  EDIT_FAMILY,
  IMAGE_PROMPT_TYPES,
  imagePromptTypeText,
  rankModels,
  RECOMMENDED_PER_TYPE,
} from './image-prompt-type-catalog.js';

const byId = new Map(IMAGE_PROMPT_TYPES.map((t) => [t.id, t]));
const top = (id: number) => byId.get(id)!.models[0];
const topFive = (id: number) => byId.get(id)!.models.slice(0, 5).map((m) => m.id);

describe('image prompt type catalog', () => {
  it('has the 158 kinds of picture of the benchmark sheet, numbered 1 to 158', () => {
    expect(IMAGE_PROMPT_TYPES.map((t) => t.id)).toEqual(Array.from({ length: 158 }, (_, i) => i + 1));
    expect(new Set(IMAGE_PROMPT_TYPES.map((t) => `${t.family}/${t.name}`)).size).toBe(158);
    expect(new Set(IMAGE_PROMPT_TYPES.map((t) => t.family))).toEqual(
      new Set([
        'Marketing & Graphic Design',
        'Product & Commercial Photography',
        'Fashion, People & Portraits',
        '2D Art & Illustration',
        '3D Graphics',
        'Realistic Images',
        'Architecture & Spatial Design',
        'Art Styles',
        'Technical & Informational Visuals',
        EDIT_FAMILY,
        'Entertainment & Lifestyle',
        'Logo Design',
      ]),
    );
  });

  it('scores 16 benchmark models, each a different callable OpenRouter model (no duplicates)', () => {
    expect(BENCHMARK_COLUMNS).toHaveLength(16);
    const ids = BENCHMARK_COLUMNS.map((c) => c.modelId);
    expect(new Set(ids).size).toBe(16);
    for (const id of ids) expect(IMAGE_MODEL_BY_ID.has(id), `${id} is not a callable model in image-models.ts`).toBe(true);
    // The sheet's models OpenRouter doesn't offer each have a stand-in with a reason
    const missing = ['Midjourney', 'Ideogram', 'Reve', 'Firefly', 'Kling', 'Leonardo', 'Stable Diffusion'];
    for (const name of missing) expect(BENCHMARK_COLUMNS.find((c) => c.benchmark.includes(name))?.substitute, name).toBeTruthy();
    expect(BENCHMARK_COLUMNS.filter((c) => c.substitute)).toHaveLength(missing.length);
  });

  it.each(IMAGE_PROMPT_TYPES.map((t) => [t.id, t.name, t] as const))('#%i %s: every model ranked by score, top five add up to 100%%', (_id, _name, t) => {
    expect(t.models).toHaveLength(16);
    expect(new Set(t.models.map((m) => m.id)).size).toBe(16);
    const scores = t.models.map((m) => m.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    for (const s of scores) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(10);
    }
    expect(t.models.filter((m) => m.recommended).map((m) => m.id)).toEqual(t.models.slice(0, RECOMMENDED_PER_TYPE).map((m) => m.id));
    expect(t.models.slice(0, 5).reduce((sum, m) => sum + m.weight, 0)).toBe(100);
    expect(t.models.slice(5).every((m) => m.weight === 0)).toBe(true);
    expect(IMAGE_STYLES).toContain(t.style);
    expect(t.style === 'edit').toBe(t.family === EDIT_FAMILY);
    expect(t.examples.length).toBeGreaterThanOrEqual(2);
    expect(t.description.length).toBeGreaterThan(15);
  });

  it('matches the benchmark sheet: the best model for a kind of picture', () => {
    // Banner, YouTube thumbnail: GPT Image 2.6 Sunburst (9.6)
    expect(top(1)).toMatchObject({ id: 'openai/gpt-image-2.6-sunburst', score: 9.6 });
    expect(top(9).id).toBe('openai/gpt-image-2.6-sunburst');
    // Logo, icon set, favicon: Recraft V4.1 (9.5 / 9.7 / 9.7)
    expect(top(16)).toMatchObject({ id: 'recraft/recraft-v4.1', score: 9.5 });
    expect(top(58)).toMatchObject({ id: 'recraft/recraft-v4.1', score: 9.7 });
    expect(top(158)).toMatchObject({ id: 'recraft/recraft-v4.1', score: 9.7 });
    // Anime art, oil painting: Midjourney (9.6) on the sheet, Krea 2 Large on OpenRouter
    expect(top(53)).toMatchObject({ id: 'krea/krea-2-large', score: 9.6 });
    expect(top(100).id).toBe('krea/krea-2-large');
    // Lookbook, professional headshot: Nano Banana (9.5)
    expect(top(40)).toMatchObject({ id: 'google/gemini-nano-banana-2.1', score: 9.5 });
    // Background removed: Seedream 5.5 (9.2); outpainting: Firefly (9.3) → Seedream 5.0 Pro
    expect(top(123)).toMatchObject({ id: 'bytedance-seed/seedream-5-5', score: 9.2 });
    expect(top(134)).toMatchObject({ id: 'bytedance-seed/seedream-5-0-pro', score: 9.3 });
    // Ink / calligraphy (Hindi scripts): GPT 9.3 and Qwen Image 3 Pro 9.3, tie → the cheaper GPT first
    expect(topFive(109).slice(0, 2)).toEqual(['openai/gpt-image-2.6-sunburst', 'qwen/qwen-image-3-pro']);
    // Chart / graph: the lowest scores of the sheet, still ranked
    expect(top(113)).toMatchObject({ id: 'openai/gpt-image-2.6-sunburst', score: 7.9 });
  });

  it('breaks equal scores by price, then speed, so a tie never costs more', () => {
    const scores = BENCHMARK_COLUMNS.map(() => 9);
    const ranked = rankModels(scores);
    const costs = ranked.map((m) => IMAGE_MODEL_BY_ID.get(m.id)!.estCostUsd);
    expect(costs).toEqual([...costs].sort((a, b) => a - b));
    expect(() => rankModels([9, 9])).toThrow(/16 scores/);
  });

  it('embeds the family, name, description and examples', () => {
    const t = byId.get(80)!;
    const text = imagePromptTypeText(t);
    expect(text).toContain('Realistic Images: Landscape');
    expect(text).toContain(t.description);
    for (const e of t.examples) expect(text).toContain(e);
  });

  it('does not score a model OpenRouter no longer lists', () => {
    const retired = new Set(ALL_IMAGE_MODELS.filter((m) => m.retired).map((m) => m.id));
    expect(retired.size).toBeGreaterThan(0);
    for (const c of BENCHMARK_COLUMNS) expect(retired.has(c.modelId)).toBe(false);
  });
});
