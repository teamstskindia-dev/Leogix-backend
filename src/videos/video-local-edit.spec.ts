import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegPath } from './gif.js';
import { applyLocalEdit, canDrawText, canWriteText, clipInfo, clipTextLines, cropFilter, firstFrame, textFilter } from './video-frames.js';

describe('ffmpeg changes to a clip: the pieces', () => {
  it('cuts to another shape around the centre, with even sizes; nothing to cut when it already has that shape', () => {
    expect(cropFilter(1280, 720, '1:1')).toBe('crop=720:720');
    expect(cropFilter(1280, 720, '9:16')).toBe('crop=404:720');
    expect(cropFilter(720, 1280, '16:9')).toBe('crop=720:404');
    expect(cropFilter(1280, 720, '16:9')).toBeUndefined();
  });

  it('only Latin words are written (drawtext breaks Devanagari letters), and not too many', () => {
    expect(canWriteText('AK Khushboo')).toBe(true);
    expect(canWriteText('Happy Birthday Riya! 🎉')).toBe(true);
    expect(canWriteText('Café 50% off')).toBe(true);
    expect(canWriteText('शुभ दीपावली')).toBe(false);
    expect(canWriteText('')).toBe(false);
    expect(canWriteText('x'.repeat(61))).toBe(false);
  });

  it('long words go on two lines split near the middle; one word stays whole', () => {
    expect(clipTextLines('AK Khushboo')).toEqual(['AK Khushboo']);
    expect(clipTextLines('Grand opening of Sharma Sweets on Diwali night')).toEqual(['Grand opening of Sharma', 'Sweets on Diwali night']);
    expect(clipTextLines('Supercalifragilisticexpialidocious-and-more')).toHaveLength(1);
  });

  it('the text filter reads the words from a file (no escaping of what the user wrote), and escapes Windows paths', () => {
    const f = textFilter(['AK Khushboo'], 'C:\\tmp\\leo\\text.txt', 'C:/Windows/Fonts/arialbd.ttf', 1280, 720, 'bottom');
    expect(f).toContain("fontfile='C\\:/Windows/Fonts/arialbd.ttf'");
    expect(f).toContain("textfile='C\\:/tmp/leo/text.txt'");
    expect(f).toContain('expansion=none');
    expect(f).toContain('y=h-text_h-58');
    expect(textFilter(['a'], '/t.txt', '/f.ttf', 720, 1280, 'top')).toContain('y=102');
  });
});

describe.skipIf(!ffmpegPath())('applyLocalEdit (real ffmpeg, no model calls)', { timeout: 60_000 }, () => {
  let dir: string;
  let clip: Buffer;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'leo-local-edit-'));
    const out = join(dir, 'clip.mp4');
    // A 3-second wide clip with sound: like a generated clip, but made locally
    execFileSync(ffmpegPath()!, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out,
    ]);
    clip = readFileSync(out);
    // Making the clip takes longer than the default 10 s when the whole suite runs at once
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('removes the sound and keeps the picture', async () => {
    const info = await clipInfo(await applyLocalEdit(clip, { kind: 'mute' }));
    expect(info).toMatchObject({ width: 640, height: 360, hasAudio: false });
  });

  it('cuts it to fewer seconds, sound kept', async () => {
    const info = await clipInfo(await applyLocalEdit(clip, { kind: 'trim', seconds: 2 }));
    expect(info.seconds).toBeGreaterThan(1.8);
    expect(info.seconds).toBeLessThan(2.3);
    expect(info.hasAudio).toBe(true);
  });

  it('cuts it square, sound kept; the same shape is returned as it was', async () => {
    expect(await clipInfo(await applyLocalEdit(clip, { kind: 'crop', aspectRatio: '1:1' }))).toMatchObject({ width: 360, height: 360, hasAudio: true });
    expect(await applyLocalEdit(clip, { kind: 'crop', aspectRatio: '16:9' })).toBe(clip);
  });

  it('writes the words on it (quotes, colons and percent signs too), sound kept', async (ctx) => {
    if (!(await canDrawText())) return ctx.skip();
    const edited = await applyLocalEdit(clip, { kind: 'text', text: `AK Khushboo: "50% off" it's new`, position: 'bottom' });
    expect(edited.equals(clip)).toBe(false);
    expect(await clipInfo(edited)).toMatchObject({ width: 640, height: 360, hasAudio: true });
  });

  it('gives the first frame as a JPEG for the face change', async () => {
    expect(await firstFrame(clip)).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  });
});
