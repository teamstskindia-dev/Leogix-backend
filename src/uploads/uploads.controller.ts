import {
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes, ApiBody } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import { AttachmentsService, MAX_UPLOAD_BYTES, type UploadedFileData } from './attachments.service.js';
import { LibraryQueryDto } from './dto/library.dto.js';

// Shown in the page itself (images, PDFs); everything else downloads as plain text, so an
// uploaded .html file can never run as a page on our domain
export const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'video/webm', 'video/quicktime']);

/** "bytes=0-1023" → the part of a file a video player asks for (Safari won't play a video without this). */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  // "bytes=-500" = the last 500 bytes
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

/** Chat attachments (logged-in users only). */
@ApiTags('Uploads')
@ApiBearerAuth('JWT-auth')
@Controller('uploads')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @ApiOperation({ summary: 'Upload file / attachment (images, documents, videos)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'File to upload (max size 25MB)',
        },
      },
      required: ['file'],
    },
  })
  @Post()
  @Throttle({ short: { limit: 3, ttl: 1000 }, medium: { limit: 20, ttl: 60_000 }, long: { limit: 200, ttl: 60 * 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } }))
  async upload(@UploadedFile() file: UploadedFileData | undefined, @Req() req: AuthenticatedRequest) {
    return await this.attachments.create(req.user!.id, file);
  }

  // Everything Leo made for the user (pictures, GIFs, videos), newest first
  @ApiOperation({ summary: 'List user media library (generated images, GIFs, videos)' })
  @Get('library')
  async library(@Query() query: LibraryQueryDto, @Req() req: AuthenticatedRequest) {
    return await this.attachments.library(req.user!.id, { before: query.before ? new Date(query.before) : undefined, kind: query.kind });
  }

  // A signed storage link for one of the user's pictures / videos / PDFs ({ url: null } for other
  // files, or when storage can't sign: then use :id/content). A page full of pictures asks for many.
  @ApiOperation({ summary: 'Short-lived direct link to an attachment (pictures, videos, PDFs)' })
  @Throttle({ short: { limit: 60, ttl: 1000 }, medium: { limit: 400, ttl: 10_000 }, long: { limit: 1500, ttl: 60_000 } })
  @Get(':id/link')
  async link(@Param('id', ParseUUIDPipe) id: string, @Query('download') download: string | undefined, @Req() req: AuthenticatedRequest) {
    return { url: await this.attachments.signedLink(req.user!.id, id, download === '1') };
  }

  // Reading the user's own files: a Library or a chat full of pictures and videos asks for many at
  // once (videos in several parts), far more than the default limit of 5 a second
  @ApiOperation({ summary: 'Stream or download attachment content by ID' })
  @Throttle({ short: { limit: 60, ttl: 1000 }, medium: { limit: 400, ttl: 10_000 }, long: { limit: 1500, ttl: 60_000 } })
  @Get(':id/content')
  async content(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest, @Res() res: Response) {
    const { row, data } = await this.attachments.content(req.user!.id, id);
    const inline = INLINE_TYPES.has(row.mimeType);
    res.setHeader('Content-Type', inline ? row.mimeType : 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (!row.mimeType.startsWith('video/')) {
      res.send(data);
      return;
    }
    // Videos: answer the player's byte-range requests so it can play and seek
    res.setHeader('Accept-Ranges', 'bytes');
    const range = byteRange(req.headers.range, data.length);
    if (range === 'invalid') {
      res.status(416).setHeader('Content-Range', `bytes */${data.length}`);
      res.end();
      return;
    }
    if (range) {
      res.status(206).setHeader('Content-Range', `bytes ${range.start}-${range.end}/${data.length}`);
      res.send(data.subarray(range.start, range.end + 1));
      return;
    }
    res.send(data);
  }

  @ApiOperation({ summary: 'Delete attachment by ID' })
  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return await this.attachments.remove(req.user!.id, id);
  }
}
