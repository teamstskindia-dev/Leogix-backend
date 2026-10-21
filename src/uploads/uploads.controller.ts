import {
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import { AttachmentsService, MAX_UPLOAD_BYTES, type UploadedFileData } from './attachments.service.js';

// Shown in the page itself (images, PDFs); everything else downloads as plain text, so an
// uploaded .html file can never run as a page on our domain
const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

/** Chat attachments (logged-in users only). */
@Controller('uploads')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Post()
  @Throttle({ short: { limit: 3, ttl: 1000 }, medium: { limit: 20, ttl: 60_000 }, long: { limit: 200, ttl: 60 * 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } }))
  async upload(@UploadedFile() file: UploadedFileData | undefined, @Req() req: AuthenticatedRequest) {
    return await this.attachments.create(req.user!.id, file);
  }

  @Get(':id/content')
  async content(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest, @Res() res: Response) {
    const { row, data } = await this.attachments.content(req.user!.id, id);
    const inline = INLINE_TYPES.has(row.mimeType);
    res.setHeader('Content-Type', inline ? row.mimeType : 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(data);
  }

  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return await this.attachments.remove(req.user!.id, id);
  }
}
