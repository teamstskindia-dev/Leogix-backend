import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegPath, run } from './gif.js';

/**
 * `count` frames spread evenly over the clip, as small JPEG data URLs for a vision model: the
 * longest side 512 px keeps the check cheap while subjects, text and faces stay readable.
 */
export async function extractFrames(video: Buffer, seconds: number, count: number, timeoutMs = 30_000): Promise<string[]> {
  const binary = ffmpegPath();
  if (!binary) throw new Error('ffmpeg is not available');
  const dir = await mkdtemp(join(tmpdir(), 'leo-frames-'));
  try {
    const input = join(dir, 'in.mp4');
    await writeFile(input, video);
    // One frame from the middle of each of `count` equal parts of the clip
    const rate = count / Math.max(seconds, 1);
    await run(
      binary,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(Math.min(0.5 / rate, Math.max(seconds - 0.1, 0))),
        '-i', input,
        '-vf', `fps=${rate.toFixed(4)},scale='if(gte(iw,ih),min(512,iw),-2)':'if(gte(iw,ih),-2,min(512,ih))'`,
        '-frames:v', String(count),
        '-q:v', '5',
        join(dir, 'f%02d.jpg'),
      ],
      timeoutMs,
    );
    const files = (await readdir(dir)).filter((f) => /^f\d+\.jpg$/.test(f)).sort();
    if (!files.length) throw new Error('no frames could be read from the clip');
    return await Promise.all(files.map(async (f) => `data:image/jpeg;base64,${(await readFile(join(dir, f))).toString('base64')}`));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
