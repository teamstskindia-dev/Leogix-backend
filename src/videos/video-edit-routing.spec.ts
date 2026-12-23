// The kind of change asked for in Leo's clip (video edit types, pgvector) picks the way it is made:
// ffmpeg on the file, a face from the user's photo, or the edit model. The planner LLM and pgvector
// are mocked: no OpenRouter call, no database, no paid model.
import { describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { ffmpegPath } from './gif.js';
import { canDrawText } from './video-frames.js';
import { describeLocalEdit, FACE_FRAME_INSTRUCTION, FACE_HOLD, LOCAL_EDIT_MODEL_ID, localEditFrom, VideoGenerationService, type PreviousVideo, type VideoPlan } from './video-generation.service.js';
import { findVideoModel, VIDEO_EDIT_MODEL, VIDEO_MODELS } from './video-models.js';
import { requirementsFromText, routeVideo } from './video-router.js';
import type { VideoEditTypeMatch } from './prompt-types/video-prompt-type.service.js';

const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
const CLIP: PreviousVideo = {
  url: 'https://files.test/clip.mp4',
  seconds: 6,
  hasAudio: true,
  aspectRatio: '16:9',
  lastFrame: 'data:image/jpeg;base64,LAST',
  shows: 'A young girl in a stadium crowd cheering for her friend, arms raised.',
  data: Buffer.from('clip'),
};
const FACE = 'data:image/png;base64,FACE';
const match = (route: string, name: string, similarity = 0.6): VideoEditTypeMatch => ({
  type: { id: 1, name, route: route as any, similarity },
  models: route === 'model' ? [{ modelId: VIDEO_EDIT_MODEL.id, score: 8 }] : [],
});

function make(edit: VideoEditTypeMatch | null | Error, answer: Record<string, unknown> | Error) {
  const complete = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return { content: JSON.stringify({ aspect_ratio: '16:9', seconds: 6, audio: true, reply: 'Ho gaya!', ...answer }) };
  });
  const promptTypes = {
    match: vi.fn(async () => null),
    matchEdit: vi.fn(async () => {
      if (edit instanceof Error) throw edit;
      return edit;
    }),
  };
  const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({}), undefined, undefined, promptTypes as any);
  const system = () => (complete.mock.calls[0] as any)[0].messages[0].content as string;
  return { svc, complete, promptTypes, system };
}

describe('localEditFrom: the ffmpeg change, or nothing when it can’t be made as asked', () => {
  it('words: from the planner, else in quotes in the message; Hindi script and nothing at all are not written', () => {
    expect(localEditFrom('text', { text: 'AK Khushboo', position: 'top' }, '', CLIP)).toEqual({ kind: 'text', text: 'AK Khushboo', position: 'top' });
    expect(localEditFrom('text', {}, 'neeche "Happy Birthday Riya" likh do', CLIP)).toEqual({ kind: 'text', text: 'Happy Birthday Riya', position: 'bottom' });
    expect(localEditFrom('text', { text: 'शुभ दीपावली' }, '', CLIP)).toBeUndefined();
    expect(localEditFrom('text', {}, 'kuch likh do', CLIP)).toBeUndefined();
  });

  it('shorter: fewer seconds than the clip; the same or longer is not a cut', () => {
    expect(localEditFrom('trim', { seconds: 3 }, '', CLIP)).toEqual({ kind: 'trim', seconds: 3 });
    expect(localEditFrom('trim', {}, 'isko 4 second ka kar do', CLIP)).toEqual({ kind: 'trim', seconds: 4 });
    expect(localEditFrom('trim', { seconds: 6 }, '', CLIP)).toBeUndefined();
    expect(localEditFrom('trim', {}, 'chhota kar do', CLIP)).toBeUndefined();
  });

  it('shape: another shape than the clip has', () => {
    expect(localEditFrom('crop', { aspect_ratio: '1:1' }, '', CLIP)).toEqual({ kind: 'crop', aspectRatio: '1:1' });
    expect(localEditFrom('crop', {}, 'make it vertical for reels', CLIP)).toEqual({ kind: 'crop', aspectRatio: '9:16' });
    expect(localEditFrom('crop', { aspect_ratio: '16:9' }, '', CLIP)).toBeUndefined();
  });

  it('says in English what was changed (kept with the clip as what it shows)', () => {
    expect(describeLocalEdit({ kind: 'text', text: 'AK Khushboo', position: 'bottom' })).toBe('Written on the clip (bottom): "AK Khushboo".');
    expect(describeLocalEdit({ kind: 'mute' })).toBe('The sound was removed.');
  });
});

describe.skipIf(!ffmpegPath())('a change ffmpeg makes on Leo’s clip', () => {
  it('"AK Khushboo likh do": written on the clip exactly, no model, nothing paid', async (ctx) => {
    if (!(await canDrawText())) return ctx.skip();
    const { svc, promptTypes, system } = make(match('text', 'Text or title on screen'), {
      previous: 'local',
      local_edit: { text: 'AK Khushboo', position: 'top' },
      prompt: 'Write "AK Khushboo" at the top. Keep everything else exactly the same.',
    });
    const plan = await svc.plan('AK Khushboo likh do upar', false, 'r1', 'pro', {}, undefined, undefined, CLIP);
    expect(promptTypes.matchEdit).toHaveBeenCalledWith('AK Khushboo likh do upar', 'r1');
    expect(system()).toContain('"local"');
    expect(system()).toContain('"local_edit": {"text"');
    expect(system()).toContain('reads this follow-up as the change "Text or title on screen"');
    expect(plan).toMatchObject({
      localEdit: { kind: 'text', text: 'AK Khushboo', position: 'top' },
      modelId: LOCAL_EDIT_MODEL_ID,
      prompt: 'Written on the clip (top): "AK Khushboo".',
      aspectRatio: '16:9',
      seconds: 6,
      audio: true,
      reply: 'Ho gaya!',
    });
    expect(plan.previous).toBeUndefined();
    expect(plan.editType?.name).toBe('Text or title on screen');
    expect(plan.routeReason).toContain('ffmpeg');
    expect(svc.modelsToTry(plan, 'pro')).toEqual([]);
  });

  it('Hindi words can’t be written by ffmpeg: the edit model writes them, as before', async () => {
    const { svc } = make(match('text', 'Text or title on screen'), {
      previous: 'local',
      local_edit: { text: 'शुभ दीपावली' },
      prompt: 'Write "शुभ दीपावली" at the bottom. Keep everything else exactly the same.',
    });
    const plan = await svc.plan('शुभ दीपावली likh do', false, 'r2', 'pro', {}, undefined, undefined, CLIP);
    expect(plan.localEdit).toBeUndefined();
    expect(plan.previous).toBe('edit');
    expect(plan.modelId).toBe(VIDEO_EDIT_MODEL.id);
    expect(plan.routeReason).toContain('[edit type: Text or title on screen 0.6]');
  });

  it('"awaaz hata do": the sound removed with ffmpeg, the clip is silent', async () => {
    const { svc } = make(match('mute', 'Remove the sound'), { previous: 'local', local_edit: {}, prompt: 'Remove the sound.' });
    const plan = await svc.plan('awaaz hata do', false, 'r3', 'pro', {}, undefined, undefined, CLIP);
    expect(plan).toMatchObject({ localEdit: { kind: 'mute' }, audio: false, prompt: 'The sound was removed.' });
  });

  it('"3 second ka kar do": cut shorter; longer than the clip goes to the edit model', async () => {
    const short = await make(match('trim', 'Make it shorter'), { previous: 'local', local_edit: { seconds: 3 }, prompt: 'Cut it.' }).svc.plan('isko 3 second ka kar do', false, 'r4', 'pro', {}, undefined, undefined, CLIP);
    expect(short).toMatchObject({ localEdit: { kind: 'trim', seconds: 3 }, seconds: 3 });
    const long = await make(match('trim', 'Make it shorter'), { previous: 'local', local_edit: { seconds: 9 }, prompt: 'Cut it.' }).svc.plan('9 second', false, 'r5', 'pro', {}, undefined, undefined, CLIP);
    expect(long.localEdit).toBeUndefined();
  });

  it('"square kar do": cut to that shape', async () => {
    const { svc } = make(match('crop', 'Change the shape'), { previous: 'local', local_edit: { aspect_ratio: '1:1' }, prompt: 'Make it square.' });
    expect(await svc.plan('square kar do', false, 'r6', 'pro', {}, undefined, undefined, CLIP)).toMatchObject({ localEdit: { kind: 'crop', aspectRatio: '1:1' }, aspectRatio: '1:1' });
  });

  it('asking for more than that one change: the planner says "edit" and the edit model makes it', async () => {
    const { svc } = make(match('text', 'Text or title on screen'), { previous: 'edit', prompt: 'Add the text "Sale" and make the shirt red. Keep everything else exactly the same.' });
    const plan = await svc.plan('Sale likh do aur shirt red karo', false, 'r7', 'pro', {}, undefined, undefined, CLIP);
    expect(plan.localEdit).toBeUndefined();
    expect(plan.previous).toBe('edit');
  });

  it('the planner down: a close match makes the change from the words alone; a far one goes as before', async () => {
    const close = await make(match('mute', 'Remove the sound', 0.62), new Error('outage')).svc.plan('awaaz hata do', false, 'r8', 'pro', {}, undefined, undefined, CLIP);
    expect(close.localEdit).toEqual({ kind: 'mute' });
    const far = await make(match('mute', 'Remove the sound', 0.3), new Error('outage')).svc.plan('awaaz hata do', false, 'r9', 'pro', {}, undefined, undefined, CLIP);
    expect(far.localEdit).toBeUndefined();
  });
});

describe('a change the edit model makes', () => {
  it('"shirt red kar do": no ffmpeg choice is offered, the kind is a hint, and the edit model makes it', async () => {
    const { svc, system } = make(match('model', 'Clothes, colour or look', 0.58), { previous: 'edit', prompt: 'Change the shirt to red. Keep everything else exactly the same.' });
    const plan = await svc.plan('shirt red kar do', false, 'r10', 'pro', {}, undefined, undefined, CLIP);
    expect(system()).not.toContain('"local"');
    expect(system()).toContain('"Clothes, colour or look"');
    expect(plan).toMatchObject({ previous: 'edit', modelId: VIDEO_EDIT_MODEL.id, sourceUrl: CLIP.url });
    expect(plan.routeReason).toBe('edit of the previous clip at 720p [edit type: Clothes, colour or look 0.58]');
  });

  it('no match, a failure or no edit types at all: exactly as before', async () => {
    for (const edit of [null, new Error('db down')]) {
      const plan = await make(edit, { previous: 'edit', prompt: 'Change the shirt to red. Keep everything else exactly the same.' }).svc.plan('shirt red kar do', false, 'r11', 'pro', {}, undefined, undefined, CLIP);
      expect(plan).toMatchObject({ previous: 'edit', routeReason: 'edit of the previous clip at 720p' });
      expect(plan.editType).toBeUndefined();
    }
    const complete = vi.fn(async () => ({ content: JSON.stringify({ seconds: 6, audio: true, reply: 'ok', previous: 'edit', prompt: 'Change it.' }) }));
    const noEdits = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({}), undefined, undefined, { match: vi.fn(async () => null) } as any);
    expect((await noEdits.plan('shirt red kar do', false, 'r12', 'pro', {}, undefined, undefined, CLIP)).previous).toBe('edit');
  });

  it('a new video with no clip before it: no edit type is looked up', async () => {
    const { svc, promptTypes } = make(match('model', 'Clothes, colour or look'), { prompt: 'A cat.' });
    await svc.plan('ek billi ka video banao', false, 'r13', 'pro');
    expect(promptTypes.matchEdit).not.toHaveBeenCalled();
  });
});

describe('a face from the user’s photo put into Leo’s clip', () => {
  const FACE_ANSWER = {
    previous: 'face',
    frame_edit: 'Replace the face of the cheering girl in the first image with the face of the man in the second image. Keep everything else the same.',
    prompt: 'A young man in a stadium crowd cheering for his friend, arms raised, crowd noise.',
    seconds: 4,
  };

  it('"is face ko ladki ki jagah laga do": a new clip of the same scene from the clip’s first frame with that face', async () => {
    const { svc, promptTypes, system } = make(match('face', 'Face or person from a photo', 0.57), FACE_ANSWER);
    const plan = await svc.plan('is face ko cheering girl ki jagah laga do', true, 'r14', 'pro', {}, undefined, FACE, CLIP);
    expect(promptTypes.matchEdit).toHaveBeenCalledWith('is face ko cheering girl ki jagah laga do', 'r14');
    expect(system()).toContain('"previous" to the JSON: "face" or "new"');
    expect(system()).toContain('A young girl in a stadium crowd cheering');
    // The video prompt keeps the face steady (the video model drifted to another face, Dec 2026)
    expect(system()).toContain('End "prompt" with one sentence that keeps that person\'s face steady');
    expect(plan).toMatchObject({
      faceSwap: { instruction: FACE_ANSWER.frame_edit },
      usePicture: true,
      aspectRatio: '16:9',
      // The clip's length, not the planner's
      seconds: 6,
      prompt: FACE_ANSWER.prompt,
    });
    expect(plan.previous).toBeUndefined();
    expect(plan.sourceUrl).toBeUndefined();
    // Routed like a clip from a picture of a real person: Seedance refuses those, so it is only a backup
    expect(plan.modelId).toBe(VIDEO_MODELS.veoLite.id);
    expect(plan.route!.indexOf(VIDEO_MODELS.seedanceMini.id)).toBeGreaterThan(plan.route!.indexOf(VIDEO_MODELS.veoLite.id));
    expect(plan.routeReason).toContain("face from the photo put into the previous clip's first and last frames [edit type: Face or person from a photo 0.57]");
  });

  it('the planner says it is a new video of the person: the photo starts the clip, as before', async () => {
    const { svc } = make(match('face', 'Face or person from a photo'), { previous: 'new', prompt: 'The man walks in a park.' });
    const plan = await svc.plan('is photo wale ka park mein walk ka video banao', true, 'r15', 'pro', {}, undefined, FACE, CLIP);
    expect(plan.faceSwap).toBeUndefined();
    expect(plan.prompt).toBe('The man walks in a park.');
  });

  it('a photo after a clip that is not about a face: nothing about the face is offered', async () => {
    const { svc, system } = make(match('model', 'Clothes, colour or look'), { prompt: 'The man waves.' });
    const plan = await svc.plan('isko animate karo', true, 'r16', 'pro', {}, undefined, FACE, CLIP);
    expect(system()).not.toContain('"face" or "new"');
    expect(plan.faceSwap).toBeUndefined();
  });

  it('the planner down and a close match: the default instruction, and the scene is what the clip showed', async () => {
    const { svc } = make(match('face', 'Face or person from a photo', 0.6), new Error('outage'));
    const plan = await svc.plan('is face ko video mein laga do', true, 'r17', 'pro', {}, undefined, FACE, CLIP);
    expect(plan.faceSwap).toEqual({ instruction: FACE_FRAME_INSTRUCTION });
    expect(plan.prompt).toBe(`${CLIP.shows} ${FACE_HOLD}`);
  });

  it('no file of the clip (it could not be read): no face change', async () => {
    const { svc, promptTypes } = make(match('face', 'Face or person from a photo'), FACE_ANSWER);
    const plan = await svc.plan('is face ko video mein laga do', true, 'r18', 'pro', {}, undefined, FACE, { ...CLIP, data: undefined });
    expect(promptTypes.matchEdit).not.toHaveBeenCalled();
    expect(plan.faceSwap).toBeUndefined();
  });
});

describe('the face stays to the last second: the clip\'s own last frame with the face ends the clip', () => {
  const FRAME = 'data:image/png;base64,FRAME';
  const LAST = 'data:image/png;base64,LAST';
  const facePlan = (over: Partial<VideoPlan> = {}): VideoPlan => ({
    aspectRatio: '16:9', seconds: 8, audio: true, prompt: 'A vendor shouts on an Indian road.', reply: 'ok', blocked: false, method: 'llm',
    faceSwap: { instruction: FACE_FRAME_INSTRUCTION }, usePicture: true, ...over,
  });
  const sent = async (plan: VideoPlan, image?: string) => {
    const bodies: any[] = [];
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, settings, loadRoutingConfig({}));
    svc.pollIntervalMs = 1;
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
    svc.fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/videos')) {
        bodies.push(JSON.parse(init?.body as string));
        return json({ id: 'j' }, 202);
      }
      if (url.endsWith('/videos/j')) return json({ status: 'completed' });
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } });
    }) as any;
    await svc.generate(plan, 'pro', image);
    return bodies[0];
  };

  it('Veo gets the first frame with the face to start and the clip\'s last frame with the face to end: two different frames', async () => {
    const body = await sent(facePlan({ faceSwap: { instruction: FACE_FRAME_INSTRUCTION, lastFrame: LAST }, modelId: VIDEO_MODELS.veoLite.id, route: [VIDEO_MODELS.veoLite.id] }), FRAME);
    expect(body.model).toBe(VIDEO_MODELS.veoLite.id);
    expect(body.frame_images).toEqual([
      { type: 'image_url', image_url: { url: FRAME }, frame_type: 'first_frame' },
      { type: 'image_url', image_url: { url: LAST }, frame_type: 'last_frame' },
    ]);
  });

  it('no last frame with the face (it could not be made): only the first frame, never the same frame twice, which kept the clip still', async () => {
    const body = await sent(facePlan({ modelId: VIDEO_MODELS.veoLite.id, route: [VIDEO_MODELS.veoLite.id] }), FRAME);
    expect(body.frame_images).toEqual([{ type: 'image_url', image_url: { url: FRAME }, frame_type: 'first_frame' }]);
  });

  it('a model without a last frame (Grok Lite), or a clip that is not a face change: only the first frame, as before', async () => {
    const grok = await sent(facePlan({ faceSwap: { instruction: FACE_FRAME_INSTRUCTION, lastFrame: LAST }, modelId: VIDEO_MODELS.grokLite.id, route: [VIDEO_MODELS.grokLite.id] }), FRAME);
    expect(grok.frame_images).toEqual([{ type: 'image_url', image_url: { url: FRAME }, frame_type: 'first_frame' }]);
    const animate = await sent(facePlan({ faceSwap: undefined, modelId: VIDEO_MODELS.veoLite.id, route: [VIDEO_MODELS.veoLite.id] }), FRAME);
    expect(animate.frame_images).toEqual([{ type: 'image_url', image_url: { url: FRAME }, frame_type: 'first_frame' }]);
  });

  it('routing a face clip: models that take a last frame first, Grok Lite only after them', () => {
    const input = { tier: 'pro' as const, seconds: 8, exactLength: false, audio: true, fromImage: true, aspectRatio: '16:9' as const, requirements: requirementsFromText('A vendor shouts on an Indian road.', true) };
    const face = routeVideo({ ...input, lastFrame: true }).ranked;
    const grokAt = face.findIndex((m) => m.id === VIDEO_MODELS.grokLite.id);
    expect(face[0].id).toBe(VIDEO_MODELS.veoLite.id);
    expect(grokAt).toBeGreaterThan(0);
    // Every model before Grok Lite takes a last frame, and none after it is missing one but Grok
    expect(face.slice(0, grokAt).every((m) => m.lastFrame)).toBe(true);
    expect(face.filter((m) => !m.lastFrame).map((m) => m.id)).toEqual([VIDEO_MODELS.grokLite.id]);
    // A shorter clip, where Grok Lite is the cheapest by far: still the last one tried
    const cheap = routeVideo({ ...input, lastFrame: true, seconds: 4 }).ranked;
    expect(cheap.findIndex((m) => m.id === VIDEO_MODELS.grokLite.id)).toBe(cheap.length - 1);
    // Other clips from a picture: the order is not changed by this
    expect(routeVideo(input).ranked.map((m) => m.id)).toEqual(routeVideo({ ...input, lastFrame: false }).ranked.map((m) => m.id));
  });

  it('without smart routing too: a face clip tries a model that takes a last frame before Grok Lite', () => {
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, settings, loadRoutingConfig({}));
    const tried = svc.modelsToTry(facePlan({ modelId: VIDEO_MODELS.grokLite.id }), 'pro', true);
    expect(tried[0].lastFrame).toBe(true);
    expect(findVideoModel(tried[0].id)?.lastFrame).toBe(true);
    // Not a face change: the planner's pick still goes first
    expect(svc.modelsToTry(facePlan({ faceSwap: undefined, modelId: VIDEO_MODELS.grokLite.id }), 'pro', true)[0].id).toBe(VIDEO_MODELS.grokLite.id);
  });
});
