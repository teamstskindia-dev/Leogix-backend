import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegPath, gifFilter, gifFirstFrame, videoToGif } from './gif.js';

/** Frames in a GIF: one graphic control block (21 F9 04) per frame. */
function gifFrames(gif: Buffer): number {
  let n = 0;
  for (let i = 0; i + 2 < gif.length; i++) if (gif[i] === 0x21 && gif[i + 1] === 0xf9 && gif[i + 2] === 0x04) n++;
  return n;
}
const gifSize = (gif: Buffer) => ({ width: gif.readUInt16LE(6), height: gif.readUInt16LE(8) });

describe('gifFilter', () => {
  it('scales the longest side, keeps the frame rate and builds one palette for the whole clip', () => {
    const f = gifFilter(15, 480, 256);
    expect(f).toContain('fps=15');
    expect(f).toContain('min(480,iw)');
    expect(f).toContain('palettegen=max_colors=256');
    expect(f).toContain('paletteuse');
  });
});

describe.skipIf(!ffmpegPath())('videoToGif (real ffmpeg, no model calls)', () => {
  let dir: string;
  const clip = (w: number, h: number, seconds: number) => {
    const out = join(dir, `clip-${w}x${h}.mp4`);
    // A moving test pattern: like a generated clip, but made locally
    execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=24:duration=${seconds}`, '-pix_fmt', 'yuv420p', out]);
    return readFileSync(out);
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gif-spec-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('a wide 4-second clip becomes a looping 480px GIF at 15 fps', async () => {
    const gif = await videoToGif(clip(1280, 720, 4));
    expect(gif.subarray(0, 6).toString()).toBe('GIF89a');
    expect(gif.includes(Buffer.from('NETSCAPE2.0'))).toBe(true); // loops forever
    expect(gifSize(gif)).toEqual({ width: 480, height: 270 });
    expect(gifFrames(gif)).toBeGreaterThanOrEqual(58);
    expect(gifFrames(gif)).toBeLessThanOrEqual(61);
  }, 60_000);

  it('a tall clip keeps its shape (480px high)', async () => {
    const gif = await videoToGif(clip(720, 1280, 2));
    expect(gifSize(gif)).toEqual({ width: 270, height: 480 });
  }, 60_000);

  it('a long clip is cut to the GIF length', async () => {
    const gif = await videoToGif(clip(640, 360, 10), 3);
    expect(gifFrames(gif)).toBeLessThanOrEqual(46);
  }, 60_000);

  it('a file that is not a video fails clearly (the caller then sends the video)', async () => {
    await expect(videoToGif(Buffer.from('not a video'))).rejects.toThrow(/ffmpeg failed/);
  }, 60_000);
});

describe.skipIf(!ffmpegPath())('gifFirstFrame (real ffmpeg)', () => {
  it('gives the first frame of a GIF as a PNG, for models that take no GIFs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gif-frame-'));
    try {
      const out = join(dir, 'a.gif');
      execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10:duration=1', out]);
      const png = await gifFirstFrame(readFileSync(out));
      expect(png.subarray(1, 4).toString()).toBe('PNG');
      expect(png.readUInt32BE(16)).toBe(320);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
