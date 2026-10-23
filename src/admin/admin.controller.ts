import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsDate, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { AdminGuard } from '../auth/admin.js';
import { AdminService } from './admin.service.js';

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

/** Usage and cost tracking for the team (admin accounts only). */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get('overview')
  async overview(@Query() query: OverviewQueryDto) {
    return await this.admin.overview(query.days ?? 30);
  }

  @Get('requests')
  async requests(@Query() query: RequestsQueryDto) {
    return await this.admin.requests({
      days: query.days ?? 30,
      userId: query.userId,
      limit: query.limit ?? 100,
      before: query.before,
    });
  }
}
