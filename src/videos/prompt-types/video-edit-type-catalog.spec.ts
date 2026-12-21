import { describe, expect, it } from 'vitest';
import { VIDEO_EDIT_MODEL, VIDEO_RATING_KEYS } from '../video-models.js';
import {
  FACE_EDIT_TYPE_ID,
  isLocalEditRoute,
  LOCAL_EDIT_ROUTES,
  VIDEO_EDIT_ROUTES,
  VIDEO_EDIT_TYPES,
  videoEditModels,
  videoEditTypeModels,
  videoEditTypeText,
} from './video-edit-type-catalog.js';

describe('video edit type catalog', () => {
  it('ids are unique, stable numbers (they are the database ids)', () => {
    const ids = VIDEO_EDIT_TYPES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => Number.isInteger(id) && id > 0)).toBe(true);
    expect(VIDEO_EDIT_TYPES.find((t) => t.id === FACE_EDIT_TYPE_ID)?.route).toBe('face');
  });

  it('every type has a name, a description, 3+ examples and a known route; every route has a type', () => {
    for (const t of VIDEO_EDIT_TYPES) {
      expect(t.name.trim()).not.toBe('');
      expect(t.description.trim()).not.toBe('');
      expect(t.examples.length).toBeGreaterThanOrEqual(3);
      expect(VIDEO_EDIT_ROUTES).toContain(t.route);
    }
    for (const route of VIDEO_EDIT_ROUTES) expect(VIDEO_EDIT_TYPES.some((t) => t.route === route)).toBe(true);
  });

  it('only the changes the edit model makes have needs, and they rank the edit model (0-10)', () => {
    for (const t of VIDEO_EDIT_TYPES) {
      const ranked = videoEditTypeModels(t, [VIDEO_EDIT_MODEL]);
      if (t.route === 'model') {
        expect(Object.keys(t.needs).length).toBeGreaterThan(0);
        expect(Object.keys(t.needs).every((k) => (VIDEO_RATING_KEYS as readonly string[]).includes(k))).toBe(true);
        expect(ranked.map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
        expect(ranked[0].score).toBeGreaterThan(0);
        expect(ranked[0].score).toBeLessThanOrEqual(10);
      } else {
        expect(t.needs).toEqual({});
        expect(ranked).toEqual([]);
      }
    }
  });

  it('editing turned off: no edit model is ranked', () => {
    const shirt = VIDEO_EDIT_TYPES.find((t) => t.route === 'model')!;
    expect(videoEditTypeModels(shirt, [])).toEqual([]);
    expect(videoEditModels().every((m) => m.id === VIDEO_EDIT_MODEL.id)).toBe(true);
  });

  it('the ffmpeg routes are text, mute, trim and crop', () => {
    expect([...LOCAL_EDIT_ROUTES].sort()).toEqual(['crop', 'mute', 'text', 'trim']);
    expect(isLocalEditRoute('text')).toBe(true);
    expect(isLocalEditRoute('model')).toBe(false);
    expect(isLocalEditRoute('face')).toBe(false);
  });

  it('the embedded text says it is a change to an existing video, with the examples', () => {
    const text = videoEditTypeText(VIDEO_EDIT_TYPES[0]);
    expect(text.startsWith('Change to an existing video: Face or person from a photo.')).toBe(true);
    expect(text).toContain('- is face ko video wali ladki ki jagah laga do');
  });
});
