import { Controller, Get, Param, ParseUUIDPipe, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { AdminGuard } from '../auth/admin.js';
import { AdminService } from './admin.service.js';
import { byteRange, INLINE_TYPES } from '../uploads/uploads.controller.js';

export class OverviewQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}

export class RequestsQueryDto extends OverviewQueryDto {
  // A user's id, or "guest" for signed-out requests
  @IsOptional()
  @IsString()
  @Matches(/^(guest|[0-9a-f-]{36})$/i)
  userId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;

  // Cursor: `nextBefore` from the previous page
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  before?: Date;
}

export class AdminMediaQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f-]{36}$/i)
  userId?: string;

  @IsOptional()
  @IsIn(['all', 'image', 'video', 'gif'])
  kind?: 'all' | 'image' | 'video' | 'gif';

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  before?: Date;
}

export class TransactionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;

  @IsOptional()
  @IsIn(['all', 'credit', 'debit'])
  type?: 'all' | 'credit' | 'debit';

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  before?: Date;
}

/** Usage and cost tracking for the team (admin accounts only). */
@ApiTags('Admin')
@ApiBearerAuth('JWT-auth')
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @ApiOperation({ summary: 'Get live OpenRouter wallet balance and API key status' })
  @Get('wallet')
  async wallet() {
    return await this.admin.wallet();
  }

  @ApiOperation({ summary: 'Get unified wallet transaction history (credits & debits)' })
  @Get('transactions')
  async transactions(@Query() query: TransactionsQueryDto) {
    return await this.admin.transactions({
      days: query.days ?? 30,
      type: query.type ?? 'all',
      search: query.search,
      limit: query.limit ?? 50,
      before: query.before,
    });
  }

  @ApiOperation({ summary: 'Get single request usage details by ID' })
  @Get('requests/:id')
  async requestDetails(@Param('id') id: string) {
    return await this.admin.requestDetails(id);
  }

  @ApiOperation({ summary: 'High-level usage, token spend, and user overview (Admin only)' })
  @Get('overview')
  async overview(@Query() query: OverviewQueryDto) {
    return await this.admin.overview(query.days ?? 30);
  }

  @ApiOperation({ summary: 'Paginated API request activity log (Admin only)' })
  @Get('requests')
  async requests(@Query() query: RequestsQueryDto) {
    return await this.admin.requests({
      days: query.days ?? 30,
      userId: query.userId,
      limit: query.limit ?? 100,
      before: query.before,
    });
  }

  @ApiOperation({ summary: 'Query generated media gallery (Admin only)' })
  @Get('media')
  async media(@Query() query: AdminMediaQueryDto) {
    return await this.admin.media({
      days: query.days,
      userId: query.userId,
      kind: query.kind,
      search: query.search,
      limit: query.limit ?? 30,
      before: query.before,
    });
  }

  @ApiOperation({ summary: 'Stream media content for admin preview' })
  @Throttle({ short: { limit: 60, ttl: 1000 }, medium: { limit: 400, ttl: 10_000 }, long: { limit: 1500, ttl: 60_000 } })
  @Get('media/:id/content')
  async mediaContent(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { row, data } = await this.admin.mediaContent(id);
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
    // Videos: byte-range requests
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
}
