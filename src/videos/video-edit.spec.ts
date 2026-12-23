import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { AttachmentsService } from '../uploads/attachments.service.js';
import { ffmpegPath } from './gif.js';
import { clipInfo, lastFrame, parseClipInfo, removeAudio, withSoundOf } from './video-frames.js';
import { askChangeReply, askSubjectReply, SAME_FACE, VideoGenerationService, type PreviousVideo, type VideoPlan } from './video-generation.service.js';
import { asksReshoot, namesVideo, previousVideoUse, soundInText } from './video-intent.js';
import { editBackupEnabled, editVideoModel, editVideoModels, VIDEO_EDIT_BACKUP_MODEL, VIDEO_EDIT_MODEL, VIDEO_MODEL_LIST, VIDEO_MODELS } from './video-models.js';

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
  it.each(['the video which u have created usmein logo add krdo', 'ab iss video mein shirt black karo', 'pichli wali video ko slow karo', 'same video but longer', 'इस वीडियो में आवाज़ डालो'])(
    'names the clip already in the chat: %s',
    (t) => expect(namesVideo(t)).toBe(true),
  );
  it.each(['ek video banao', 'is photo ka video bana do', 'make a video of a cat', 'mujhe ek video ki zarurat hai'])('does not name a clip: %s', (t) => expect(namesVideo(t)).toBe(false));
  it.each(['ek billi ka video banao blue background ke saath', 'isko 10 second ka karo', 'kaisa laga?', 'isme audio Hindi mein hai kya?', 'thanks'])('neither: %s', (t) =>
    expect(previousVideoUse(t)).toBeUndefined(),
  );
});

describe('planning a change to the previous clip', () => {
  it('"edit": the clip goes to the edit model at its own length and shape, and only the change is the prompt', async () => {
    const { svc, complete } = planner({ previous: 'edit', prompt: "Change the man's shirt to red. Keep everything else exactly the same.", reply: "Here's your video!" });
    const plan = await svc.plan('make the shirt red', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(plan).toMatchObject({ previous: 'edit', sourceUrl: PREVIOUS.url, seconds: 4, aspectRatio: '9:16', audio: true, modelId: VIDEO_EDIT_MODEL.id });
    // Whatever the local .env says about the Grok backup
    vi.stubEnv('VIDEO_EDIT_GROK_BACKUP', 'false');
    try {
      expect(svc.modelsToTry(plan, 'pro').map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(systemOf(complete)).toContain('"edit" or "continue" or "new"');
  });

  it('the planner is told that a logo or text on clothes is an edit, not a new clip', async () => {
    const { svc, complete } = planner({ previous: 'edit', prompt: 'Add a white letter T logo on both shirts. Keep everything else exactly the same.', reply: 'Ye raha!' });
    await svc.plan('dono ki shirt pe T logo lagao', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(systemOf(complete)).toContain('A logo, text, a name or a print added on clothes or on anything in the clip');
  });

  it('the planner is told never to name a model, and a model name it writes anyway never reaches the user', async () => {
    const { svc, complete } = planner({ previous: 'edit', prompt: 'Show the face of the man. Keep everything else the same.', reply: "Here's your video, edited with Grok!", note: 'The clip is made with Veo instead of at 480p, as it is better for lip-sync.' });
    const plan = await svc.plan('show his face too', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(systemOf(complete)).toContain('never name an AI model or provider');
    expect(plan.reply).toBe("Here's your video!");
    expect(plan.note ?? '').toBe('');
  });

  it('a question from the planner stays a question: never "Here\'s your video!" when no clip is made', async () => {
    // The planner asks in Hinglish; the message reads as English, so its question can't be shown
    const { svc } = planner({ ask: true, prompt: '', reply: 'Kaunsa slider hatana hai? Thoda detail mein batao.' });
    const plan = await svc.plan('slider remove krdo ..', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(plan.ask).toBe(true);
    expect(plan.reply).toBe(askChangeReply('slider remove krdo ..'));
    expect(plan.reply).not.toMatch(/here's your video/i);
    // Without a clip to change: what the video should show
    const fresh = await planner({ ask: true, prompt: '', reply: 'Video mein kya dikhana hai?' }).svc.plan('make a video', false, 'r', 'pro', {}, CONTEXT);
    expect(fresh.reply).toBe(askSubjectReply('make a video'));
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

describe('Grok as the backup edit model (VIDEO_EDIT_GROK_BACKUP)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('true / false decides it; never for a clip over 8.7 seconds or over the budget', () => {
    expect(editBackupEnabled({})).toBe(false);
    expect(editBackupEnabled({ VIDEO_EDIT_GROK_BACKUP: 'false' })).toBe(false);
    expect(editBackupEnabled({ VIDEO_EDIT_GROK_BACKUP: 'true' })).toBe(true);
    const on = { VIDEO_EDIT_GROK_BACKUP: 'true' };
    expect(editVideoModels('pro', 8, {}).map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
    expect(editVideoModels('pro', 8, on).map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id, VIDEO_EDIT_BACKUP_MODEL.id]);
    expect(editVideoModels('pro', 10, on).map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
    // Free: 4 seconds of Grok is $0.28, over the plan's limit
    expect(editVideoModels('free', 4, on).map((m) => m.id)).toEqual([VIDEO_EDIT_MODEL.id]);
    expect(editVideoModels('guest', 4, on)).toEqual([]);
    // Never offered for a new clip
    expect(VIDEO_MODEL_LIST.map((m) => m.id)).not.toContain(VIDEO_EDIT_BACKUP_MODEL.id);
  });

  const editWith = (omniFails: boolean) => {
    const bodies: any[] = [];
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, settings, loadRoutingConfig({}));
    svc.pollIntervalMs = 1;
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
    svc.fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/videos')) {
        const body = JSON.parse(init?.body as string);
        bodies.push(body);
        if (omniFails && body.model === VIDEO_EDIT_MODEL.id) return json({ error: { message: 'Storage is off for this project. Visit www.aistudio.google.com/logs to update storage settings or contact your project admin' } }, 400);
        return json({ id: 'j' }, 202);
      }
      if (url.endsWith('/videos/j')) return json({ status: 'completed' });
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } });
    }) as any;
    const plan: VideoPlan = { aspectRatio: '9:16', seconds: 8, audio: true, prompt: 'Add a suitable sound.', reply: 'ok', blocked: false, method: 'llm', previous: 'edit', sourceUrl: PREVIOUS.url };
    return { bodies, run: () => svc.generate(plan, 'pro') };
  };

  it('true: Gemini Omni fails, Grok changes the clip without duration or resolution (it keeps the clip\'s own)', async () => {
    vi.stubEnv('VIDEO_EDIT_GROK_BACKUP', 'true');
    const { bodies, run } = editWith(true);
    const video = await run();
    expect(video.model.id).toBe(VIDEO_EDIT_BACKUP_MODEL.id);
    expect(video.fallbackCount).toBe(1);
    expect(video.failures?.[0]).toMatch(/^google\/gemini-omni-1\.2-flash: .*Storage is off/);
    expect(bodies.map((b) => b.model)).toEqual([VIDEO_EDIT_MODEL.id, VIDEO_EDIT_BACKUP_MODEL.id]);
    expect(bodies[1]).toEqual({
      model: VIDEO_EDIT_BACKUP_MODEL.id,
      task: 'edit',
      input_references: [{ type: 'video_url', video_url: { url: PREVIOUS.url } }],
      prompt: 'Add a suitable sound.',
    });
  });

  it('true: Grok is not called when Gemini Omni works', async () => {
    vi.stubEnv('VIDEO_EDIT_GROK_BACKUP', 'true');
    const { bodies, run } = editWith(false);
    expect((await run()).model.id).toBe(VIDEO_EDIT_MODEL.id);
    expect(bodies.map((b) => b.model)).toEqual([VIDEO_EDIT_MODEL.id]);
  });

  it('false: Gemini Omni only, as before', async () => {
    vi.stubEnv('VIDEO_EDIT_GROK_BACKUP', 'false');
    const { bodies, run } = editWith(true);
    await expect(run()).rejects.toThrow();
    expect(bodies.map((b) => b.model)).toEqual([VIDEO_EDIT_MODEL.id]);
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

  it('puts one clip’s sound on another, at the length of the picture (cut or followed by silence)', async () => {
    // A 2-second clip with sound, and a 6-second one
    const sound = (seconds: number) => {
      const out = join(dir, `sound-${seconds}.mp4`);
      execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=160x90:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=880:duration=${seconds}`, '-c:a', 'aac', '-pix_fmt', 'yuv420p', out]);
      return readFileSync(out);
    };
    for (const from of [sound(2), sound(6)]) {
      const info = await clipInfo(await withSoundOf(clip(false), from));
      expect(info).toMatchObject({ width: 360, height: 640, hasAudio: true });
      expect(info.seconds).toBeCloseTo(4, 0);
    }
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

describe('"redo" (wahi shot dobara): a close-up, another angle or new words make the shot again from its first frame', () => {
  // The clip itself is there, so its first frame can start the new clip
  const STORED: PreviousVideo = { ...PREVIOUS, data: Buffer.from('clip') };
  const CLOSE_UP = 'A man in a blue shirt walks in a park; the camera slowly moves in to a close-up of his face.';

  it('the planner is offered "redo" only when the clip itself is there, and told an edit keeps the framing and cannot speak', async () => {
    const { svc, complete } = planner({ previous: 'redo', prompt: CLOSE_UP, reply: 'Ye raha!' });
    await svc.plan('is video mein close up karo', false, 'r', 'pro', {}, CONTEXT, undefined, STORED);
    const system = systemOf(complete);
    expect(system).toContain('"edit" or "continue" or "redo" or "new"');
    expect(system).toContain("An edit keeps the framing and can't make anyone speak (it only writes a subtitle)");
    // It sees what the clip shows, so the prompt can describe the same scene again
    expect(system).toContain(PREVIOUS.shows!);
    expect(system).toContain(SAME_FACE);
    // Camera movement and new words are no longer listed as edits
    expect(system).not.toContain('camera movement, the language or sound');
    const without = planner({ previous: 'edit', prompt: 'p', reply: 'ok' });
    await without.svc.plan('is video mein close up karo', false, 'r', 'pro', {}, CONTEXT, undefined, PREVIOUS);
    expect(systemOf(without.complete)).not.toContain('"redo"');
  });

  it('a "redo" plan: the clip\'s shape and length, Veo first, the face kept in the prompt, nothing sent to an edit model', async () => {
    const { svc } = planner({ previous: 'redo', prompt: CLOSE_UP, reply: 'Ye raha!', aspect_ratio: '16:9', seconds: 8 });
    const plan = await svc.plan('is video mein close up karo', false, 'r', 'pro', {}, CONTEXT, undefined, STORED);
    expect(plan).toMatchObject({ previous: 'redo', aspectRatio: '9:16', seconds: 4, usePicture: true, modelId: VIDEO_MODELS.veoLite.id });
    expect(plan.sourceUrl).toBeUndefined();
    expect(plan.angleFrame).toBeUndefined();
    expect(plan.prompt).toBe(`${CLOSE_UP} ${SAME_FACE}`);
    expect(svc.modelsToTry(plan, 'pro', true)[0].id).toBe(VIDEO_MODELS.veoLite.id);
    expect(svc.modelsToTry(plan, 'pro', true).every((m) => m.id !== VIDEO_EDIT_MODEL.id)).toBe(true);
    expect(plan.routeReason).toContain("the previous clip's first frame, made again with Veo");
  });

  it('new words are a "redo" with Veo, which lip-syncs; a length written in the message wins over the clip\'s', async () => {
    const said = 'The man looks at the camera and says in a warm voice: "Have this biscuit."';
    const plan = await planner({ previous: 'redo', prompt: said, reply: 'ok' }).svc.plan("is video mein character bole 'have this biscuit', 8 second", false, 'r', 'pro', {}, CONTEXT, undefined, STORED);
    expect(plan).toMatchObject({ previous: 'redo', modelId: VIDEO_MODELS.veoLite.id, seconds: 8 });
    expect(plan.prompt).toContain('"Have this biscuit."');
  });

  it('another angle: the planner\'s "frame_edit" redraws the first frame first; no face line when nobody is in the clip', async () => {
    const instruction = 'Show this same scene from the front at eye level: the same man with the same face and clothes, in the same park.';
    const angle = await planner({ previous: 'redo', prompt: 'The man walks towards the camera, seen from the front.', reply: 'ok', frame_edit: instruction }).svc.plan('front angle se dikhao', false, 'r', 'pro', {}, CONTEXT, undefined, STORED);
    expect(angle.angleFrame).toEqual({ instruction });
    expect(angle.routeReason).toContain('first frame redrawn from another angle');
    const lake = await planner({ previous: 'redo', prompt: 'A mountain lake at sunrise; the camera slowly pulls back.', reply: 'ok' }).svc.plan('thoda door se dikhao', false, 'r', 'pro', {}, CONTEXT, undefined, { ...STORED, shows: 'A mountain lake at sunrise.' });
    expect(lake.prompt).toBe('A mountain lake at sunrise; the camera slowly pulls back.');
  });

  it('a square clip: Veo makes only wide or tall clips, so another model that takes the frame makes it', async () => {
    const plan = await planner({ previous: 'redo', prompt: CLOSE_UP, reply: 'ok' }).svc.plan('is video mein close up karo', false, 'r', 'pro', {}, CONTEXT, undefined, { ...STORED, aspectRatio: '1:1' });
    expect(plan.previous).toBe('redo');
    expect(plan.aspectRatio).toBe('1:1');
    expect(plan.routeReason).not.toContain('with Veo');
  });

  it.each(["character bole 'have this biscuit'", 'close-up karo', 'thoda door se dikhao', 'camera angle change karo', 'zoom in karo', 'is video mein face dikhao'])('word rule: "%s" asks for the shot again', (t) => expect(asksReshoot(t)).toBe(true));
  it.each(['make the shirt red', 'logo add krdo', 'sound hata do', 'ek ladki ka close-up video banao', 'close-up kar sakte ho?'])('word rule: "%s" does not', (t) => expect(asksReshoot(t)).toBe(false));

  it('without a planner: a close-up or new words are a "redo" from what the clip showed; other changes stay edits', async () => {
    const { svc } = planner(new Error('down'));
    const redo = await svc.plan("character bole 'have this biscuit'", false, 'r', 'pro', {}, CONTEXT, undefined, STORED);
    expect(redo).toMatchObject({ previous: 'redo', method: 'rules' });
    expect(redo.prompt).toBe(`${PREVIOUS.shows} Now: character bole 'have this biscuit'. ${SAME_FACE}`);
    expect((await svc.plan('make the shirt red', false, 'r', 'pro', {}, CONTEXT, undefined, STORED)).previous).toBe('edit');
    expect((await svc.plan('ek ladki ka close-up video banao', false, 'r', 'pro', {}, CONTEXT, undefined, STORED)).previous).toBeUndefined();
  });
});
