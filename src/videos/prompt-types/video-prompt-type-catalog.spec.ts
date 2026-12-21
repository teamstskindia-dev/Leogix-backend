import { describe, expect, it } from 'vitest';
import { VIDEO_EDIT_MODEL, VIDEO_MODEL_LIST, VIDEO_MODELS, VIDEO_RATING_KEYS } from '../video-models.js';
import { ANIMATE_PHOTO_TYPE_ID, VIDEO_PROMPT_TYPES, videoPromptTypeText, videoTypeModels, videoTypeScore } from './video-prompt-type-catalog.js';

const byName = (name: string) => VIDEO_PROMPT_TYPES.find((t) => t.name === name)!;
const best = (name: string) => videoTypeModels(byName(name))[0].id;

describe('video prompt type catalog', () => {
  it('has unique, stable ids and names', () => {
    const ids = VIDEO_PROMPT_TYPES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(VIDEO_PROMPT_TYPES.map((t) => t.name)).size).toBe(ids.length);
    expect(VIDEO_PROMPT_TYPES.find((t) => t.id === ANIMATE_PHOTO_TYPE_ID)?.name).toBe('Animate a photo');
  });

  it('every type has a description, three or more examples and valid needs', () => {
    for (const t of VIDEO_PROMPT_TYPES) {
      expect(t.description.length, t.name).toBeGreaterThan(10);
      expect(t.examples.length, t.name).toBeGreaterThanOrEqual(3);
      const keys = Object.keys(t.needs);
      expect(keys.length, t.name).toBeGreaterThan(0);
      for (const k of keys) expect(VIDEO_RATING_KEYS as readonly string[], t.name).toContain(k);
      for (const w of Object.values(t.needs)) expect(w, t.name).toBeGreaterThan(0);
    }
  });

  it('every type ranks every new-clip model, and never the edit model', () => {
    for (const t of VIDEO_PROMPT_TYPES) {
      const ranked = videoTypeModels(t);
      expect(ranked.map((m) => m.id).sort()).toEqual(VIDEO_MODEL_LIST.map((m) => m.id).sort());
      expect(ranked.some((m) => m.id === VIDEO_EDIT_MODEL.id)).toBe(false);
      for (const m of ranked) {
        expect(m.score).toBeGreaterThanOrEqual(0);
        expect(m.score).toBeLessThanOrEqual(10);
      }
      // Best first
      expect(ranked.map((m) => m.score)).toEqual(ranked.map((m) => m.score).sort((a, b) => b - a));
    }
  });

  it('a score is the model’s ratings weighted by what the type needs, out of 10', () => {
    const ratings = { realism: 5, motion: 3, cinematic: 0, animation: 0, detail: 0, adherence: 0, audio: 0 };
    // (5*1 + 3*1) / 2 * 2 = 8
    expect(videoTypeScore({ ratings }, { realism: 1, motion: 1 })).toBe(8);
    expect(videoTypeScore({ ratings }, { realism: 3 })).toBe(10);
    expect(videoTypeScore({ ratings }, {})).toBe(0);
  });

  it('puts the model made for each kind first', () => {
    // Animation: Wan 3.0 (animation 5)
    expect(best('Anime')).toBe(VIDEO_MODELS.wan3.id);
    expect(best('Cartoon for kids')).toBe(VIDEO_MODELS.wan3.id);
    // Real people, speech and action: Veo 3.1 Lite
    expect(best('Person talking / dialogue')).toBe(VIDEO_MODELS.veoLite.id);
    expect(best('Sports')).toBe(VIDEO_MODELS.veoLite.id);
    expect(best('Everyday life scene')).toBe(VIDEO_MODELS.veoLite.id);
    // Product shots and drone moves: Seedance 2.0 Mini (cinematic 5, detail 5)
    expect(best('Product ad')).toBe(VIDEO_MODELS.seedanceMini.id);
    expect(best('Drone & aerial shot')).toBe(VIDEO_MODELS.seedanceMini.id);
  });

  it('embeds the family with the name, description and examples', () => {
    const text = videoPromptTypeText(byName('Sports'));
    expect(text).toContain('Video, Action & Sports: Sports.');
    expect(text).toContain('- boys playing cricket in a narrow gully');
  });
});
