import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegPath, run } from './gif.js';
import type { VideoAspectRatio } from './video-models.js';

/** What a finished clip really is, read from the file. A field is missing when ffmpeg can't tell. */
export interface ClipInfo {
  seconds?: number;
  width?: number;
  height?: number;
  // Whether the file has a sound track at all (not whether it is loud enough to hear)
  hasAudio?: boolean;
}

/** Runs `work` with the clip saved as a file in its own temporary folder. */
async function withClip<T>(video: Buffer, work: (binary: string, input: string, dir: string) => Promise<T>): Promise<T> {
  const binary = ffmpegPath();
  if (!binary) throw new Error('ffmpeg is not available');
  const dir = await mkdtemp(join(tmpdir(), 'leo-clip-'));
  try {
    const input = join(dir, 'in.mp4');
    await writeFile(input, video);
    return await work(binary, input, dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Reads ffmpeg's description of a file ("Duration: …", "Stream #0:1 … Audio: aac"). */
export function parseClipInfo(text: string): ClipInfo {
  const video = /Stream #[^\n]*Video:[^\n]*/.exec(text)?.[0];
  // Not a readable video: nothing can be said about its sound either
  if (!video) return {};
  const time = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const size = /[ ,](\d{2,5})x(\d{2,5})(?=[ ,[]|$)/.exec(video);
  return {
    ...(time ? { seconds: Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) } : {}),
    ...(size ? { width: Number(size[1]), height: Number(size[2]) } : {}),
    hasAudio: /Stream #[^\n]*Audio:/.test(text),
  };
}

/** Length, size and sound track of a clip. Never throws: {} when it can't be read. */
export async function clipInfo(video: Buffer, timeoutMs = 15_000): Promise<ClipInfo> {
  try {
    return await withClip(
      video,
      (binary, input) =>
        new Promise<ClipInfo>((resolve) => {
          // Without an output file ffmpeg prints the description and exits with an error: expected
          execFile(binary, ['-hide_banner', '-i', input], { timeout: timeoutMs, windowsHide: true }, (_err, _out, stderr) => resolve(parseClipInfo(String(stderr))));
        }),
    );
  } catch {
    return {};
  }
}

/** The last frame of a clip as a JPEG data URL: the first frame of the clip that continues it. */
export async function lastFrame(video: Buffer, timeoutMs = 30_000): Promise<string> {
  return await withClip(video, async (binary, input, dir) => {
    const output = join(dir, 'last.jpg');
    // Every frame of the last second overwrites the same file, so the last one stays
    await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', '-sseof', '-1', '-i', input, '-update', '1', '-q:v', '2', output], timeoutMs);
    return `data:image/jpeg;base64,${(await readFile(output)).toString('base64')}`;
  });
}

/** The first frame of a clip as a JPEG data URL: the frame a face from the user's photo is put into. */
export async function firstFrame(video: Buffer, timeoutMs = 30_000): Promise<string> {
  return await withClip(video, async (binary, input, dir) => {
    const output = join(dir, 'first.jpg');
    await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', '-q:v', '2', output], timeoutMs);
    return `data:image/jpeg;base64,${(await readFile(output)).toString('base64')}`;
  });
}

/** The same clip without its sound track (the picture is copied, not encoded again). */
export async function removeAudio(video: Buffer, timeoutMs = 30_000): Promise<Buffer> {
  return await withClip(video, async (binary, input, dir) => {
    const output = join(dir, 'silent.mp4');
    await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-c', 'copy', '-an', output], timeoutMs);
    return await readFile(output);
  });
}

/**
 * `video`'s picture with the sound track of `from` (a face put into Leo's clip keeps the clip's own
 * sound: the video model makes new sound every time). Always `video`'s length: the sound is cut when
 * `from` is longer, silence follows when it is shorter. The picture is copied, not encoded again.
 */
export async function withSoundOf(video: Buffer, from: Buffer, timeoutMs = 30_000): Promise<Buffer> {
  return await withClip(video, async (binary, input, dir) => {
    const source = join(dir, 'sound.mp4');
    const output = join(dir, 'out.mp4');
    await writeFile(source, from);
    await run(
      binary,
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-i', source, '-filter_complex', '[1:a:0]apad[a]', '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', output],
      timeoutMs,
    );
    return await readFile(output);
  });
}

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

// ---------- Changes made on the file itself (video edit types "text", "mute", "trim", "crop") ----------

export type TextPosition = 'top' | 'center' | 'bottom';

/** A change to Leo's clip made with ffmpeg: exact, free, and no AI model. */
export type LocalVideoEdit =
  | { kind: 'text'; text: string; position: TextPosition }
  | { kind: 'mute' }
  | { kind: 'trim'; seconds: number }
  | { kind: 'crop'; aspectRatio: VideoAspectRatio };

// Words that can be written on a clip: Latin letters, digits, punctuation and symbols. ffmpeg's
// drawtext does not join Devanagari letters correctly, so Hindi words go to the edit model instead
const WRITABLE_TEXT = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Zs}]+$/u;
export const MAX_CLIP_TEXT = 60;
export const canWriteText = (text: string) => !!text.trim() && text.trim().length <= MAX_CLIP_TEXT && WRITABLE_TEXT.test(text.trim());

/** The font words are written in: VIDEO_TEXT_FONT, else DejaVu Sans Bold (Docker image) or Arial Bold (Windows). */
export function videoTextFont(env: Record<string, string | undefined> = process.env): string | undefined {
  return [env.VIDEO_TEXT_FONT, '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'C:/Windows/Fonts/arialbd.ttf'].find((p): p is string => !!p && existsSync(p));
}

let drawText: Promise<boolean> | undefined;
/** Whether this ffmpeg can write words on a clip (built with drawtext) and a font is there. Asked once. */
export function canDrawText(): Promise<boolean> {
  const binary = ffmpegPath();
  if (!binary || !videoTextFont()) return Promise.resolve(false);
  drawText ??= new Promise<boolean>((resolve) => {
    execFile(binary, ['-hide_banner', '-filters'], { timeout: 15_000, windowsHide: true }, (_err, out) => resolve(/\bdrawtext\b/.test(String(out))));
  });
  return drawText;
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
const SHAPES: Record<VideoAspectRatio, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1 };

/** The ffmpeg crop that cuts a `width` x `height` clip to `aspect` around its centre; undefined when it already has that shape. */
export function cropFilter(width: number, height: number, aspect: VideoAspectRatio): string | undefined {
  const target = SHAPES[aspect];
  if (Math.abs(width / height - target) < 0.02) return undefined;
  const [w, h] = width / height > target ? [even(height * target), even(height)] : [even(width), even(width / target)];
  return `crop=${w}:${h}`;
}

/** Splits words longer than one line into two lines, as evenly as the spaces allow. */
export function clipTextLines(text: string, perLine = 28): string[] {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= perLine || !t.includes(' ')) return [t];
  const middle = t.length / 2;
  const cut = [...t.matchAll(/ /g)].map((m) => m.index!).reduce((best, i) => (Math.abs(i - middle) < Math.abs(best - middle) ? i : best));
  return [t.slice(0, cut), t.slice(cut + 1)];
}

// A path inside an ffmpeg filter: forward slashes, and the drive's ':' and any quote escaped
const filterPath = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

/** The drawtext filter: white bold words on a soft dark band, centred, sized to fit the frame. */
export function textFilter(lines: string[], textFile: string, font: string, width: number, height: number, position: TextPosition): string {
  const longest = Math.max(...lines.map((l) => l.length), 1);
  const size = Math.max(14, Math.round(Math.min(height / (lines.length > 1 ? 13 : 11), (width * 0.88) / (longest * 0.58))));
  const margin = Math.round(height * 0.08);
  const y = position === 'top' ? String(margin) : position === 'center' ? '(h-text_h)/2' : `h-text_h-${margin}`;
  return [
    `drawtext=fontfile='${filterPath(font)}'`,
    `textfile='${filterPath(textFile)}'`,
    'expansion=none',
    'fontcolor=white',
    `fontsize=${size}`,
    `line_spacing=${Math.round(size / 4)}`,
    'box=1',
    'boxcolor=black@0.45',
    `boxborderw=${Math.round(size / 3)}`,
    'x=(w-text_w)/2',
    `y=${y}`,
  ].join(':');
}

// The picture is encoded again (the sound copied): plain H.264 any browser plays, starting at once
const ENCODE = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];

/**
 * Makes a change to Leo's clip on the file itself: words written on it, the sound removed, cut to
 * fewer seconds, or cut to another shape around its centre. Throws when ffmpeg can't.
 */
export async function applyLocalEdit(video: Buffer, edit: LocalVideoEdit, timeoutMs = 120_000): Promise<Buffer> {
  if (edit.kind === 'mute') return await removeAudio(video, timeoutMs);
  const info = edit.kind === 'trim' ? {} : await clipInfo(video);
  return await withClip(video, async (binary, input, dir) => {
    const output = join(dir, 'edited.mp4');
    const head = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input];
    if (edit.kind === 'trim') {
      await run(binary, [...head, '-t', String(edit.seconds), ...ENCODE, '-c:a', 'aac', output], timeoutMs);
    } else {
      const { width, height } = info;
      if (!width || !height) throw new Error('the clip size could not be read');
      let filter: string;
      if (edit.kind === 'crop') {
        const crop = cropFilter(width, height, edit.aspectRatio);
        if (!crop) return video;
        filter = crop;
      } else {
        const font = videoTextFont();
        if (!font) throw new Error('no font to write text with');
        const lines = clipTextLines(edit.text);
        const textFile = join(dir, 'text.txt');
        await writeFile(textFile, lines.join('\n'), 'utf8');
        filter = textFilter(lines, textFile, font, width, height, edit.position);
      }
      await run(binary, [...head, '-vf', filter, ...ENCODE, '-c:a', 'copy', output], timeoutMs);
    }
    return await readFile(output);
  });
}
