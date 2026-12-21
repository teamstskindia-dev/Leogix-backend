import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { Attachment, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ChatMessageParam, ContentPart } from '../llm/openrouter.client.js';
import { StorageService } from './storage.service.js';
import { extractText, OFFICE_EXTENSIONS, TEXT_EXTENSIONS } from './extract-text.js';
import { gifFirstFrame } from '../videos/gif.js';
import { clipInfo, lastFrame } from '../videos/video-frames.js';
import type { PreviousVideo } from '../videos/video-generation.service.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
// Items per page of the Library (everything Leo made for the user)
export const LIBRARY_PAGE = 40;
export type LibraryKind = 'image' | 'gif' | 'video';
// Images and PDFs of the latest turns that carry them are shown to the model again; older ones
// are only mentioned by name, so a long chat with many photos doesn't get slow and expensive
const FULL_FILE_TURNS = 2;
// Older documents are trimmed: the latest message gets the whole extracted text
const OLDER_DOC_CHARS = 8_000;
const IMAGE_TOKENS = 1_000;

export type AttachmentKind = 'image' | 'pdf' | 'document';
/** A photo Leo made for a slide: part of the presentation, not a picture shown in the chat or the library. */
export const SLIDE_PHOTO_KIND = 'slide';

/** What multer hands over for one uploaded file (memory storage). */
export interface UploadedFileData {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface PublicAttachment {
  id: string;
  name: string;
  kind: string;
  mimeType: string;
  size: number;
}

/** A chat turn as the client sent it, with the files attached to it (user turns only). */
export interface TurnWithFiles {
  role: 'user' | 'assistant';
  content: string;
  attachmentIds?: string[];
}

export interface ModelInput {
  messages: ChatMessageParam[];
  // Text-only version for the router (classification, token and cost estimates)
  routerMessages: { role: 'user' | 'assistant'; content: string }[];
  requiresVision: boolean;
  extraInputTokens: number;
}

const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
// Videos Leo makes (never uploaded by users)
const VIDEO_TYPES: Record<string, string> = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const LEGACY_OFFICE: Record<string, string> = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' };
// Files the browser may load from a signed storage link (shown in the page, never run as a page)
const SIGNABLE_TYPES = new Set([...Object.keys(IMAGE_TYPES), ...Object.keys(VIDEO_TYPES), 'application/pdf']);

/** The file really is what it claims to be (magic bytes), so a renamed file can't slip through. */
function looksLike(kind: 'jpg' | 'png' | 'webp' | 'gif' | 'pdf', b: Buffer) {
  switch (kind) {
    case 'jpg':
      return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'png':
      return b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    case 'webp':
      return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
    case 'gif':
      return b.length >= 6 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a');
    case 'pdf':
      return b.toString('latin1', 0, 5) === '%PDF-';
  }
}

export const toPublic = (a: Pick<Attachment, 'id' | 'name' | 'kind' | 'mimeType' | 'size'>): PublicAttachment => ({
  id: a.id,
  name: a.name,
  kind: a.kind,
  mimeType: a.mimeType,
  size: a.size,
});

const DEFAULT_FILE_PROMPT = 'Please look at the attached file(s) and tell me what they contain.';

/**
 * Chat uploads: images (seen by vision models), PDFs (read by OpenRouter's file parser) and
 * documents (text extracted here). Logged-in users only; files live in Supabase Storage.
 */
@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);
  // A video player asks for a clip in many byte ranges (play, seek): recent clips are kept in
  // memory for a few minutes, so each range doesn't download the whole file from storage again
  // Recently shown files (videos and pictures), so the Library, a chat full of pictures and a
  // video player's many range requests don't download the same file from storage again
  private readonly videoCache = new Map<string, { data: Buffer; at: number }>();
  private static readonly VIDEO_CACHE_MS = 10 * 60_000;
  private static readonly VIDEO_CACHE_BYTES = 200 * 1024 * 1024;
  // Downloads in progress: requests for the same file at the same moment share one download
  private readonly loading = new Map<string, Promise<Buffer>>();

  private loadVideo(path: string): Promise<Buffer> {
    const pending = this.loading.get(path);
    if (pending) return pending;
    const load = this.loadCached(path).finally(() => this.loading.delete(path));
    this.loading.set(path, load);
    return load;
  }

  private async loadCached(path: string): Promise<Buffer> {
    const now = Date.now();
    const hit = this.videoCache.get(path);
    if (hit && now - hit.at < AttachmentsService.VIDEO_CACHE_MS) {
      // Most recently used goes last (Map keeps insertion order)
      this.videoCache.delete(path);
      this.videoCache.set(path, { data: hit.data, at: hit.at });
      return hit.data;
    }
    const data = await this.storage.get(path);
    this.videoCache.set(path, { data, at: now });
    let total = 0;
    for (const v of this.videoCache.values()) total += v.data.length;
    for (const [key, v] of this.videoCache) {
      if (total <= AttachmentsService.VIDEO_CACHE_BYTES && now - v.at < AttachmentsService.VIDEO_CACHE_MS) break;
      if (key === path) continue;
      this.videoCache.delete(key);
      total -= v.data.length;
    }
    return data;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async create(userId: string, file?: UploadedFileData): Promise<PublicAttachment> {
    if (!this.storage.isConfigured()) throw new ServiceUnavailableException('File uploads are not available right now.');
    if (!file?.buffer?.length) throw new BadRequestException('Please choose a file to upload.');

    const name = (file.originalname || 'file').replace(/[\\/]/g, '_').slice(0, 200);
    const ext = extname(name).slice(1).toLowerCase();
    let kind: AttachmentKind;
    let mimeType = file.mimetype;
    let extractedText: string | null = null;

    const imageExt = IMAGE_TYPES[file.mimetype];
    if (imageExt) {
      if (!looksLike(imageExt as 'jpg', file.buffer)) throw new BadRequestException("This image file looks damaged or isn't really an image.");
      kind = 'image';
    } else if (ext === 'pdf' || file.mimetype === 'application/pdf') {
      if (!looksLike('pdf', file.buffer)) throw new BadRequestException("This PDF looks damaged and can't be opened.");
      kind = 'pdf';
      mimeType = 'application/pdf';
    } else if (TEXT_EXTENSIONS.has(ext) || OFFICE_EXTENSIONS.has(ext)) {
      kind = 'document';
      try {
        extractedText = extractText(file.buffer, ext);
      } catch (err) {
        this.logger.warn(`Could not read ${ext} upload: ${(err as Error).message}`);
        throw new BadRequestException("Couldn't read this file. It may be damaged or password-protected.");
      }
      if (!extractedText.trim()) throw new BadRequestException("This document doesn't contain any readable text.");
    } else if (LEGACY_OFFICE[ext]) {
      throw new BadRequestException(`Old .${ext} files aren't supported. Please save it as .${LEGACY_OFFICE[ext]} and try again.`);
    } else {
      throw new BadRequestException("This file type isn't supported. Try an image, PDF, Word, Excel, PowerPoint or text file.");
    }

    const id = randomUUID();
    const storagePath = `${userId}/${id}${ext ? `.${ext}` : ''}`;
    try {
      await this.storage.put(storagePath, file.buffer, mimeType || 'application/octet-stream');
    } catch (err) {
      this.logger.error(`Upload to storage failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Could not save the file. Please try again.');
    }

    const row = await this.prisma.attachment.create({
      data: { id, userId, kind, name, mimeType: mimeType || 'application/octet-stream', size: file.buffer.length, storagePath, extractedText },
    });
    return toPublic(row);
  }

  /**
   * Stores a picture, video or GIF Leo created, as an attachment of the user (linked to Leo's reply
   * afterwards). `prompt` (what it was made from) is kept so "another one" or "same as a GIF" later
   * knows what it shows. `as`: the id it was promised under, or another kind (SLIDE_PHOTO_KIND).
   */
  async createGenerated(userId: string, data: Buffer, mimeType: string, name: string, prompt?: string, as: { id?: string; kind?: string } = {}): Promise<PublicAttachment> {
    const id = as.id ?? randomUUID();
    const kind = mimeType.startsWith('video/') ? 'video' : 'image';
    const ext = kind === 'video' ? (VIDEO_TYPES[mimeType] ?? 'mp4') : (IMAGE_TYPES[mimeType] ?? 'png');
    const storagePath = `${userId}/generated/${id}.${ext}`;
    try {
      await this.storage.put(storagePath, data, mimeType);
    } catch (err) {
      this.logger.error(`Saving a generated ${kind} failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException(`The ${kind} was created but could not be saved. Please try again.`);
    }
    const row = await this.prisma.attachment.create({
      // For files Leo made, extractedText holds the prompt they were made from
      data: { id, userId, kind: as.kind ?? kind, name: `${name}.${ext}`, mimeType, size: data.length, storagePath, extractedText: prompt?.slice(0, 3000) || null },
    });
    return toPublic(row);
  }

  /**
   * Pictures as data URLs, e.g. to send to an image model for editing. A GIF becomes its first frame
   * as a PNG (the models don't take GIFs). Unreadable files are skipped.
   */
  async imageDataUrls(files: Attachment[]): Promise<string[]> {
    const images = files.filter((f) => f.kind === 'image');
    const loaded = await Promise.all(
      images.map(async (f) => {
        try {
          const data = await this.storage.get(f.storagePath);
          if (f.mimeType === 'image/gif') return `data:image/png;base64,${(await gifFirstFrame(data)).toString('base64')}`;
          return `data:${f.mimeType};base64,${data.toString('base64')}`;
        } catch (err) {
          this.logger.warn(`Could not load ${f.storagePath} for editing: ${(err as Error).message}`);
          return undefined;
        }
      }),
    );
    return loaded.filter((u): u is string => !!u);
  }

  /** The pictures in the latest assistant reply of a chat (to edit "this image" Leo just made). */
  async latestGeneratedImages(userId: string, conversationId: string, lookback = 1): Promise<Attachment[]> {
    // The pictures of the newest of Leo's last `lookback` replies that has any
    const messages = await this.prisma.message.findMany({
      where: { conversationId, role: 'assistant', conversation: { userId } },
      orderBy: { createdAt: 'desc' },
      take: lookback,
      select: { attachments: true },
    });
    for (const message of messages) {
      // A GIF is not a picture an image or video model can start from
      const images = message.attachments.filter((a) => a.kind === 'image' && a.mimeType !== 'image/gif' && a.userId === userId);
      if (images.length) return images;
    }
    return [];
  }

  /**
   * The pictures the user attached to the newest of their last `lookback` messages that has any:
   * a photo asking for a fix, then "give edit image" changes that photo.
   */
  async latestUserImages(userId: string, conversationId: string, lookback = 1): Promise<Attachment[]> {
    const messages = await this.prisma.message.findMany({
      where: { conversationId, role: 'user', conversation: { userId } },
      orderBy: { createdAt: 'desc' },
      take: lookback,
      select: { attachments: true },
    });
    for (const message of messages) {
      const images = message.attachments.filter((a) => a.kind === 'image' && a.mimeType !== 'image/gif' && a.userId === userId);
      if (images.length) return images;
    }
    return [];
  }

  /**
   * Leo's replies in a chat that carried a picture, video or GIF it made, oldest first, with what
   * each one shows. The browser sends Leo's earlier replies as text only ("Ye raha aapka video!"),
   * so without this the text model thinks nothing was made and apologises for a "fake" reply.
   */
  async generatedReplies(
    userId: string,
    conversationId: string,
    take = 40,
  ): Promise<{ content: string; media: { kind: string; mimeType: string; prompt: string | null }[] }[]> {
    const messages = await this.prisma.message.findMany({
      where: { conversationId, role: 'assistant', conversation: { userId }, attachments: { some: { userId, kind: { not: SLIDE_PHOTO_KIND } } } },
      orderBy: { createdAt: 'desc' },
      take,
      select: { content: true, attachments: { where: { userId, kind: { not: SLIDE_PHOTO_KIND } }, select: { kind: true, mimeType: true, extractedText: true } } },
    });
    return messages.reverse().map((m) => ({
      content: m.content,
      media: m.attachments.map((a) => ({ kind: a.kind, mimeType: a.mimeType, prompt: a.extractedText })),
    }));
  }

  /**
   * Leo's video (or GIF) when it is the newest thing Leo made in its last `lookback` replies, so
   * "more angles", "add a song" or "part 2" right after it is read as a new video, not a picture.
   */
  async latestGeneratedVideo(userId: string, conversationId: string, lookback = 1, regenerate = false): Promise<Attachment | undefined> {
    // Regenerate answers the last question again: the clip it starts from is the one before that
    // question, not the answer being replaced ("make the shirt red" again would change the red one)
    const question = regenerate
      ? await this.prisma.message.findFirst({ where: { conversationId, role: 'user', conversation: { userId } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
      : undefined;
    const messages = await this.prisma.message.findMany({
      where: { conversationId, role: 'assistant', conversation: { userId }, ...(question ? { createdAt: { lt: question.createdAt } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: lookback,
      select: { attachments: true },
    });
    for (const message of messages) {
      const own = message.attachments.filter((a) => a.userId === userId);
      if (!own.length) continue;
      return own.find((a) => a.mimeType.startsWith('video/') || a.mimeType === 'image/gif');
    }
    return undefined;
  }

  /**
   * Leo's clip ready to be changed or continued: a link the video provider can download, its length,
   * shape and sound, and its last frame. Undefined when it can't be read (a new clip is made instead).
   */
  async previousVideo(file: Attachment): Promise<PreviousVideo | undefined> {
    try {
      const data = await this.storage.get(file.storagePath);
      const { seconds, width, height, hasAudio } = await clipInfo(data);
      if (!seconds || !width || !height) throw new Error('not a readable clip');
      const [url, frame] = await Promise.all([this.storage.signedUrl(file.storagePath), lastFrame(data).catch(() => undefined)]);
      const ratio = width / height;
      return {
        url,
        seconds: Math.round(seconds),
        hasAudio: !!hasAudio,
        aspectRatio: ratio > 1.2 ? '16:9' : ratio < 0.8 ? '9:16' : '1:1',
        lastFrame: frame,
        shows: file.extractedText?.trim() || undefined,
        // Kept for a change made on the file itself (ffmpeg) or a face put into its first frame
        data,
      };
    } catch (err) {
      this.logger.warn(`Could not load ${file.storagePath} to change or continue it: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** The user's own attachments, in the order asked for. Unknown or someone else's ids are rejected. */
  /**
   * The Library: every picture, GIF and video Leo made for the user, newest first, with the
   * prompt it was made from and the chat it is in. Pages of LIBRARY_PAGE; `before` is the
   * createdAt of the last item already shown. Files the user uploaded are not included.
   */
  async library(userId: string, opts: { before?: Date; kind?: LibraryKind } = {}) {
    const byKind: Record<LibraryKind, Prisma.AttachmentWhereInput> = {
      image: { kind: 'image', NOT: { mimeType: 'image/gif' } },
      gif: { mimeType: 'image/gif' },
      video: { kind: 'video' },
    };
    const rows = await this.prisma.attachment.findMany({
      where: {
        userId,
        // Leo's files belong to Leo's replies; uploads belong to the user's messages
        message: { role: 'assistant' },
        // A photo in a presentation is part of that file
        kind: { not: SLIDE_PHOTO_KIND },
        ...(opts.before ? { createdAt: { lt: opts.before } } : {}),
        ...(opts.kind ? byKind[opts.kind] : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: LIBRARY_PAGE + 1,
      select: {
        id: true,
        name: true,
        kind: true,
        mimeType: true,
        size: true,
        createdAt: true,
        extractedText: true,
        message: { select: { conversationId: true, conversation: { select: { title: true } } } },
      },
    });
    const page = rows.slice(0, LIBRARY_PAGE);
    return {
      items: page.map(({ extractedText, message, ...a }) => ({
        ...a,
        prompt: extractedText,
        conversationId: message?.conversationId ?? null,
        conversationTitle: message?.conversation.title ?? null,
      })),
      nextBefore: rows.length > LIBRARY_PAGE ? page.at(-1)!.createdAt.toISOString() : null,
    };
  }

  async findOwned(userId: string, ids: string[]): Promise<Map<string, Attachment>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await this.prisma.attachment.findMany({ where: { id: { in: unique }, userId } });
    if (rows.length !== unique.length) {
      throw new BadRequestException('An attached file could not be found. Please attach it again.');
    }
    return new Map(rows.map((r) => [r.id, r]));
  }

  /** Files sent with a message belong to it from now on (and can no longer be removed on their own). */
  async linkToMessage(userId: string, ids: string[], messageId: string) {
    if (!ids.length) return;
    await this.prisma.attachment.updateMany({ where: { id: { in: ids }, userId, messageId: null, projectId: null }, data: { messageId } });
  }

  async content(userId: string, id: string): Promise<{ row: Attachment; data: Buffer }> {
    const row = await this.prisma.attachment.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('File not found');
    try {
      // Videos and pictures are kept for a while (documents are opened rarely)
      const data = /^(?:video|image)\//.test(row.mimeType) ? await this.loadVideo(row.storagePath) : await this.storage.get(row.storagePath);
      return { row, data };
    } catch (err) {
      this.logger.warn(`Could not load ${row.storagePath}: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Could not load this file right now.');
    }
  }

  /**
   * A short-lived link to one of the user's pictures, videos or PDFs, so the browser loads it
   * straight from storage (with byte ranges for video) instead of through this server's memory.
   * Null for other files: documents are always sent through the backend as plain-text downloads.
   */
  async signedLink(userId: string, id: string, download = false): Promise<string | null> {
    const row = await this.prisma.attachment.findFirst({ where: { id, userId }, select: { storagePath: true, mimeType: true, name: true } });
    if (!row) throw new NotFoundException('File not found');
    if (!SIGNABLE_TYPES.has(row.mimeType) || !this.storage.isConfigured()) return null;
    try {
      return await this.storage.signedUrl(row.storagePath, download ? row.name : undefined);
    } catch (err) {
      // The caller falls back to sending the bytes itself
      this.logger.warn(`Could not sign ${row.storagePath}: ${(err as Error).message}`);
      return null;
    }
  }

  /** Allows an admin to read any attachment by id. */
  async contentForAdmin(id: string): Promise<{ row: Attachment; data: Buffer }> {
    const row = await this.prisma.attachment.findFirst({ where: { id } });
    if (!row) throw new NotFoundException('File not found');
    try {
      const data = /^(?:video|image)\//.test(row.mimeType) ? await this.loadVideo(row.storagePath) : await this.storage.get(row.storagePath);
      return { row, data };
    } catch (err) {
      this.logger.warn(`Could not load ${row.storagePath} for admin: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Could not load this file right now.');
    }
  }

  /** Removes a file the user attached but didn't send. Sent files stay with their message. */
  async remove(userId: string, id: string) {
    const row = await this.prisma.attachment.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('File not found');
    if (row.messageId) throw new BadRequestException('This file was already sent and stays with its message.');
    await this.prisma.attachment.delete({ where: { id } });
    this.videoCache.delete(row.storagePath);
    this.storage.forget(row.storagePath);
    await this.storage.remove(row.storagePath);
    return { success: true };
  }

  /**
   * Turns the chat (with attachment ids per user turn) into what the model receives: documents
   * as text, images and PDFs as content parts for the latest turns that carry them.
   */
  async buildModelInput(turns: TurnWithFiles[], files: Map<string, Attachment>): Promise<ModelInput> {
    const withBinary = turns
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => t.role === 'user' && t.attachmentIds?.some((id) => files.get(id)?.kind !== 'document'))
      .slice(-FULL_FILE_TURNS)
      .map(({ i }) => i);
    const lastIndex = turns.length - 1;

    // Download the images/PDFs that will be shown, in parallel
    const toLoad = withBinary.flatMap((i) => (turns[i].attachmentIds ?? []).map((id) => files.get(id)!)).filter((f) => f.kind !== 'document');
    const loaded = new Map<string, Buffer>();
    await Promise.all(
      toLoad.map(async (f) => {
        try {
          loaded.set(f.id, await this.storage.get(f.storagePath));
        } catch (err) {
          this.logger.warn(`Could not load ${f.storagePath} for the model: ${(err as Error).message}`);
          throw new ServiceUnavailableException('Could not open an attached file. Please try again.');
        }
      }),
    );

    let requiresVision = false;
    let extraInputTokens = 0;
    const messages: ChatMessageParam[] = [];
    const routerMessages: ModelInput['routerMessages'] = [];

    turns.forEach((turn, i) => {
      const attached = turn.role === 'user' ? (turn.attachmentIds ?? []).map((id) => files.get(id)!) : [];
      if (!attached.length) {
        messages.push({ role: turn.role, content: turn.content });
        routerMessages.push({ role: turn.role, content: turn.content });
        return;
      }

      const fullFiles = withBinary.includes(i);
      let text = turn.content.trim() || DEFAULT_FILE_PROMPT;
      const parts: ContentPart[] = [];
      for (const f of attached) {
        if (f.kind === 'document') {
          const body = i === lastIndex ? (f.extractedText ?? '') : (f.extractedText ?? '').slice(0, OLDER_DOC_CHARS);
          text += `\n\n<attached_file name="${f.name}">\n${body}\n</attached_file>`;
        } else if (fullFiles && loaded.has(f.id)) {
          const dataUrl = `data:${f.mimeType};base64,${loaded.get(f.id)!.toString('base64')}`;
          if (f.kind === 'image') {
            parts.push({ type: 'image_url', image_url: { url: dataUrl } });
            requiresVision = true;
            extraInputTokens += IMAGE_TOKENS;
          } else {
            parts.push({ type: 'file', file: { filename: f.name, file_data: dataUrl } });
            extraInputTokens += Math.min(60_000, Math.ceil(f.size / 80));
          }
        } else {
          text += `\n\n[${f.kind === 'image' ? 'Image' : 'PDF'} "${f.name}" was attached earlier in this chat]`;
        }
      }

      messages.push({ role: 'user', content: parts.length ? [{ type: 'text', text }, ...parts] : text });
      const names = attached.filter((f) => f.kind !== 'document').map((f) => `[${f.kind}: ${f.name}]`).join(' ');
      routerMessages.push({ role: 'user', content: names ? `${text}\n${names}` : text });
    });

    return { messages, routerMessages, requiresVision, extraInputTokens };
  }
}
