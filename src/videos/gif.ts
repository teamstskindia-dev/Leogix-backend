import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** The binary @ffmpeg-installer ships for this platform (it throws on a platform it has none for). */
function bundledFfmpeg(): string | undefined {
  try {
    return (createRequire(import.meta.url)('@ffmpeg-installer/ffmpeg') as { path: string }).path;
  } catch {
    return undefined;
  }
}

/** The ffmpeg binary: FFMPEG_PATH, else the one bundled for this platform. */
export function ffmpegPath(env: Record<string, string | undefined> = process.env): string | undefined {
  const path = env.FFMPEG_PATH || bundledFfmpeg();
  return path && existsSync(path) ? path : undefined;
}

export const canMakeGifs = () => !!ffmpegPath();

// Above this a GIF loads slowly in the chat; it is made again smaller
const MAX_GIF_BYTES = 6 * 1024 * 1024;
// Smooth enough for motion, small enough to load fast; the second size is the fallback
const GIF_SIZES = [
  { fps: 15, side: 480, colors: 256 },
  { fps: 12, side: 360, colors: 160 },
];

/**
 * ffmpeg filters for a good GIF: a steady frame rate, the longest side scaled down, and one colour
 * palette made from the whole clip (much less banding and flicker than the default 256-colour GIF).
 */
export function gifFilter(fps: number, side: number, colors: number): string {
  return (
    `fps=${fps},scale='if(gte(iw,ih),min(${side},iw),-2)':'if(gte(iw,ih),-2,min(${side},ih))':flags=lanczos,` +
    `split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`
  );
}

export function run(binary: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) =>
      err ? reject(new Error(`ffmpeg failed: ${String(stderr || err.message).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`)) : resolve(),
    );
  });
}

/** The first frame of a GIF as a PNG: image and video models take PNG / JPEG / WebP, not GIF. */
export async function gifFirstFrame(gif: Buffer): Promise<Buffer> {
  const binary = ffmpegPath();
  if (!binary) throw new Error('ffmpeg is not available');
  const dir = await mkdtemp(join(tmpdir(), 'leo-gif-'));
  try {
    const input = join(dir, 'in.gif');
    const output = join(dir, 'frame.png');
    await writeFile(input, gif);
    await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', output], 30_000);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Turns a short MP4 into a looping GIF (made smaller again if it comes out too big). */
export async function videoToGif(video: Buffer, maxSeconds = 8): Promise<Buffer> {
  const binary = ffmpegPath();
  if (!binary) throw new Error('ffmpeg is not available');
  const dir = await mkdtemp(join(tmpdir(), 'leo-gif-'));
  try {
    const input = join(dir, 'in.mp4');
    await writeFile(input, video);
    let gif: Buffer | undefined;
    for (const size of GIF_SIZES) {
      const output = join(dir, `out-${size.side}.gif`);
      await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(maxSeconds), '-i', input, '-an', '-vf', gifFilter(size.fps, size.side, size.colors), '-loop', '0', output], 90_000);
      gif = await readFile(output);
      if (gif.length <= MAX_GIF_BYTES) break;
    }
    return gif!;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
