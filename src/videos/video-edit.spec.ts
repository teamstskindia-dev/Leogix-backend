import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { AttachmentsService } from '../uploads/attachments.service.js';
import { ffmpegPath } from './gif.js';
import { clipInfo, lastFrame, parseClipInfo, removeAudio } from './video-frames.js';
import { VideoGenerationService, type PreviousVideo, type VideoPlan } from './video-generation.service.js';
import { previousVideoUse, soundInText } from './video-intent.js';
import { editVideoModel, VIDEO_EDIT_MODEL, VIDEO_MODEL_LIST, VIDEO_MODELS } from './video-models.js';

const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
const PREVIOUS: PreviousVideo = { url: 'https://files.test/clip.mp4?token=t', seconds: 4, hasAudio: true, aspectRatio: '9:16', lastFrame: 'data:image/jpeg;base64,LAST', shows: 'A man in a blue shirt walks in a park.' };
const CONTEXT = "User: a man walking in a park\nLeo: Here's your video!";

const planner = (answer: object | Error) => {
  const complete = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return { content: JSON.stringify(answer) };
  });
  return { svc: new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({})), complete };
};
const systemOf = (complete: ReturnType<typeof vi.fn>) => (complete.mock.calls[0] as any)[0].messages[0].content as string;

describe('sound: the message wins over the panel', () => {
  it('reads sound words only when they name the sound', () => {
    expect(soundInText('rain video with music')).toBe(true);
    expect(soundInText('Hindi voiceover chahiye')).toBe(true);
    expect(soundInText('bina awaaz ke')).toBe(false);
    expect(soundInText('two people talking in a cafe')).toBeUndefined();
  });

  it.each([
    ['rain in Mumbai with music', false, true],
    ['rain in Mumbai without sound', true, false],
    ['rain in Mumbai', false, false],
    ['rain in Mumbai', true, true],
    ['rain in Mumbai', undefined, true],
  ])('"%s" with the panel at %s → sound %s', async (text, panel, expected) => {
    expect((await planner({ prompt: 'p', reply: 'ok' }).svc.plan(text, false, 'r', 'pro', { audio: panel })).audio).toBe(expected);
    expect((await planner(new Error('down')).svc.plan(text, false, 'r', 'pro', { audio: panel })).audio).toBe(expected);
  });
});

describe('what a follow-up does with the previous clip (word rules)', () => {
  it.each(['part 2 banao', 'iska next part', 'aage kya hua dikhao', 'continue this', 'make it longer'])('continue: %s', (t) => expect(previousVideoUse(t)).toBe('continue'));
  it.each(['make the shirt red', 'isme background change karo', 'is video mein Hindi audio daalo', 'remove the dog'])('edit: %s', (t) => expect(previousVideoUse(t)).toBe('edit'));
  it.each(['ek billi ka video banao blue background ke saath', 'isko 10 second ka karo', 'kaisa laga?', 'isme audio Hindi mein hai kya?', 'thanks'])('neither: %s', (t) =>
    expect(previousVideoUse(t)).toBeUndefined(),
  );
});

describe('planning a change to the previous clip', () => {
  it('"edit": the clip goes to the edit model at its own length and shape, and only the change is the prompt', async () => {
    const { svc, complete } = planner({ previous: 'edit', prompt: "Change the man's shirt to red. Keep everything else exactly the same.", reply: "Here's your video!" });
    const plan = await svc.plan('make the shirt red', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(plan).toMatchObject({ previous: 'edit', sourceUrl: PREVIOUS.url, seconds: 4, aspectRatio: '9:16', audio: true, modelId: VIDEO_EDIT_MODEL.id });
    expect(svc.modelsToTry(plan, 'pro').map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
    expect(systemOf(complete)).toContain('"edit" or "continue" or "new"');
  });

  it('"continue": a normal model that starts from a picture, in the shape of the clip before', async () => {
    const plan = await planner({ previous: 'continue', prompt: 'The man sits on a bench.', reply: 'ok' }).svc.plan('part 2', false, 'r', 'pro', { aspectRatio: '16:9' }, CONTEXT, undefined, PREVIOUS);
    expect(plan).toMatchObject({ previous: 'continue', aspectRatio: '9:16' });
    expect(plan.sourceUrl).toBeUndefined();
    expect(VIDEO_MODEL_LIST.map((m) => m.id)).toContain(plan.modelId);
  });

  it('"new", a blocked request, no previous clip or a GIF: planned as before', async () => {
    const answer = { previous: 'edit', prompt: 'p', reply: 'ok' };
    expect((await planner({ ...answer, previous: 'new' }).svc.plan('a dog video', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS)).previous).toBeUndefined();
    expect((await planner({ ...answer, blocked: true }).svc.plan('x', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS)).previous).toBeUndefined();
    expect((await planner(answer).svc.plan('shirt red karo', false, 'r', 'pro', { gif: true }, CONTEXT, undefined, PREVIOUS)).previous).toBeUndefined();
    const none = planner(answer);
    expect((await none.svc.plan('shirt red karo', false, 'r', 'pro', {}, CONTEXT)).previous).toBeUndefined();
    expect(systemOf(none.complete)).not.toContain('Previous video: Leo');
  });

  it('with the planner down the words decide, and the edit is still only the change', async () => {
    const plan = await planner(new Error('down')).svc.plan('make the shirt red', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(plan).toMatchObject({ previous: 'edit', prompt: 'make the shirt red. Keep everything else exactly the same.' });
    const next = await planner(new Error('down')).svc.plan('part 2 banao', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(next.previous).toBe('continue');
    expect(next.prompt).toContain('A man in a blue shirt');
  });

  it('a silent clip stays silent unless sound is asked for', async () => {
    const silent = { ...PREVIOUS, hasAudio: false };
    const answer = { previous: 'edit', prompt: 'p', reply: 'ok' };
    expect((await planner(answer).svc.plan('make the shirt red', false, 'r', 'pro', {}, CONTEXT, undefined, silent)).audio).toBe(false);
    expect((await planner(answer).svc.plan('add music', false, 'r', 'pro', {}, CONTEXT, undefined, silent)).audio).toBe(true);
  });
});

describe('the edit model', () => {
  it('is never used for a new clip', () => {
    expect(VIDEO_MODEL_LIST.map((m) => m.id)).not.toContain(VIDEO_EDIT_MODEL.id);
    expect(Object.values(VIDEO_MODELS).map((m) => m.id)).not.toContain(VIDEO_EDIT_MODEL.id);
  });

  it('720p within the budget, 360p when that is all the plan can afford, nothing for guests', () => {
    expect(editVideoModel('pro', 8)).toMatchObject({ resolution: '720p', usdPerSecond: 0.0695 });
    expect(editVideoModel('free', 4)).toMatchObject({ resolution: '360p', usdPerSecond: 0.0232 });
    expect(editVideoModel('guest', 4)).toBeUndefined();
  });

  it('sends the clip as OpenRouter documents it: task "edit", one video_url, the duration', async () => {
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
    const plan: VideoPlan = { aspectRatio: '9:16', seconds: 8, audio: true, prompt: 'Change the shirt to red.', reply: 'ok', blocked: false, method: 'llm', previous: 'edit', sourceUrl: PREVIOUS.url };
    await svc.generate(plan, 'pro');
    expect(bodies).toEqual([
      {
        model: VIDEO_EDIT_MODEL.id,
        task: 'edit',
        duration: 8,
        resolution: '720p',
        input_references: [{ type: 'video_url', video_url: { url: PREVIOUS.url } }],
        prompt: 'Change the shirt to red.',
      },
    ]);
  });
});

describe('parseClipInfo', () => {
  it('says nothing about a file that is not a video', () => {
    expect(parseClipInfo('in.mp4: Invalid data found when processing input')).toEqual({});
  });
});

describe.skipIf(!ffmpegPath())('reading clips (real ffmpeg, no model calls)', () => {
  let dir: string;
  // A moving test pattern, with a tone as its sound
  const clip = (sound: boolean) => {
    const out = join(dir, `clip-${sound}.mp4`);
    execFileSync(ffmpegPath()!, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24:duration=4',
      ...(sound ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'aac'] : []),
      '-pix_fmt', 'yuv420p', out,
    ]);
    return readFileSync(out);
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'edit-spec-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('finds the length, size and whether there is a sound track', async () => {
    expect(await clipInfo(clip(true))).toEqual({ seconds: expect.closeTo(4, 0), width: 360, height: 640, hasAudio: true });
    expect((await clipInfo(clip(false))).hasAudio).toBe(false);
    expect(await clipInfo(Buffer.from('not a video'))).toEqual({});
  }, 60_000);

  it('takes the very last frame, and removes the sound', async () => {
    // Blue, then red for the last 0.2 s only
    const out = join(dir, 'colours.mp4');
    const colour = (c: string, seconds: number) => ['-f', 'lavfi', '-i', `color=${c}:size=320x180:rate=25:duration=${seconds}`];
    execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', ...colour('blue', 3.8), ...colour('red', 0.2), '-filter_complex', 'concat=n=2:v=1', '-pix_fmt', 'yuv420p', out]);
    const frame = await lastFrame(readFileSync(out));
    expect(frame).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    const jpg = join(dir, 'last.jpg');
    writeFileSync(jpg, Buffer.from(frame.split(',')[1], 'base64'));
    const [r, , b] = execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-i', jpg, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    expect(r).toBeGreaterThan(200);
    expect(b).toBeLessThan(50);
    expect(await clipInfo(await removeAudio(clip(true)))).toMatchObject({ width: 360, hasAudio: false });
  }, 60_000);

  const generateWith = async (model: 'edit' | 'grok', file: Buffer, audio: boolean) => {
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, settings, loadRoutingConfig({}));
    svc.pollIntervalMs = 1;
    svc.fetchImpl = (async (url: string) =>
      url.endsWith('/content?index=0')
        ? new Response(new Uint8Array(file), { headers: { 'Content-Type': 'video/mp4' } })
        : new Response(JSON.stringify({ id: 'j', status: 'completed' }), { headers: { 'Content-Type': 'application/json' } })) as any;
    const plan: VideoPlan = { aspectRatio: '9:16', seconds: 4, audio, prompt: 'p', reply: 'ok', blocked: false, method: 'llm', modelId: VIDEO_MODELS.grokLite.id, ...(model === 'edit' ? { previous: 'edit' as const, sourceUrl: PREVIOUS.url } : {}) };
    return await svc.generate(plan, 'pro');
  };

  it('a finished clip is checked for sound when sound was wanted', async () => {
    expect((await generateWith('grok', clip(true), true)).missingSound).toBeUndefined();
    expect((await generateWith('grok', clip(false), true)).missingSound).toBe(true);
    expect((await generateWith('grok', clip(false), false)).missingSound).toBeUndefined();
  }, 60_000);

  it('the edit model always adds sound: removed when the clip should be silent', async () => {
    const video = await generateWith('edit', clip(true), false);
    expect((await clipInfo(video.data)).hasAudio).toBe(false);
  }, 60_000);

  it('AttachmentsService.previousVideo: link, length, shape, sound, last frame and the file; undefined when unreadable', async () => {
    const stored = clip(true);
    const storage = { get: vi.fn().mockResolvedValue(stored), signedUrl: vi.fn().mockResolvedValue('https://files.test/a') };
    const svc = new AttachmentsService({} as any, storage as any);
    const file = { storagePath: 'u/generated/a.mp4', extractedText: 'A park.' } as any;
    expect(await svc.previousVideo(file)).toEqual({
      url: 'https://files.test/a',
      seconds: 4,
      hasAudio: true,
      aspectRatio: '9:16',
      lastFrame: expect.stringMatching(/^data:image\/jpeg/),
      shows: 'A park.',
      // For a change made on the file (ffmpeg) or a face put into its first frame
      data: stored,
    });
    storage.get.mockResolvedValue(Buffer.from('broken'));
    expect(await svc.previousVideo(file)).toBeUndefined();
  }, 60_000);
});

describe('regenerating an edit starts from the clip before the question, not from the answer being replaced', () => {
  it('looks only at replies older than the last question', async () => {
    const asked = new Date('2026-12-16T10:00:00Z');
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { message: { findMany, findFirst: vi.fn().mockResolvedValue({ createdAt: asked }) } };
    const svc = new AttachmentsService(prisma as any, {} as any);
    await svc.latestGeneratedVideo('u', 'c', 3, true);
    expect(findMany.mock.calls[0][0].where.createdAt).toEqual({ lt: asked });
    await svc.latestGeneratedVideo('u', 'c', 3);
    expect(findMany.mock.calls[1][0].where.createdAt).toBeUndefined();
  });
});
