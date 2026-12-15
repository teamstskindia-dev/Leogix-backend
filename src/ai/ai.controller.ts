import {
  Controller,
  Post,
  Get,
  Body,
  Res,
  UseGuards,
  Req,
  HttpException,
  ForbiddenException,
  Query,
  ParseIntPipe,
  DefaultValuePipe,
  HttpCode,
  Delete,
  Param,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { AiService } from './ai.service.js';
import { ChatRequestDto, EnhancePromptDto, TranscribeDto } from './dto/chat.dto.js';
import { TranscribeService } from './transcribe.service.js';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import { UsageTrackerService } from '../llm/usage-tracker.service.js';
import { UserMemoryService } from './user-memory.service.js';

@ApiTags('AI')
@Controller('ai')
export class AiController {
  constructor(
    private readonly aiService: AiService,
    private readonly tracker: UsageTrackerService,
    private readonly userMemory: UserMemoryService,
    private readonly transcriber: TranscribeService,
  ) {}

  // Voice typing: a recorded clip comes back as text for the input box
  @ApiOperation({ summary: 'Speech-to-text audio transcription (voice typing)' })
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ short: { limit: 2, ttl: 1000 }, medium: { limit: 12, ttl: 60_000 }, long: { limit: 120, ttl: 60 * 60_000 } })
  @Post('transcribe')
  @HttpCode(200)
  async transcribe(@Body() dto: TranscribeDto, @Req() req: AuthenticatedRequest) {
    await this.aiService.useHelper('voice', req.user ?? undefined, req.ip);
    return await this.transcriber.transcribe(dto.audio, dto.format);
  }

  // What Leo remembers about the user across chats (Settings > Memory)
  @ApiOperation({ summary: 'List user memories' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('memories')
  async listMemories(@Req() req: AuthenticatedRequest) {
    return await this.userMemory.list(req.user!.id);
  }

  @ApiOperation({ summary: 'Delete a specific user memory' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Delete('memories/:id')
  async deleteMemory(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return await this.userMemory.remove(req.user!.id, id);
  }

  @ApiOperation({ summary: 'Clear all user memories' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Delete('memories')
  async clearMemories(@Req() req: AuthenticatedRequest) {
    return await this.userMemory.clear(req.user!.id);
  }

  @ApiOperation({ summary: 'Check AI service status' })
  @Get('status')
  getStatus() {
    return {
      status: 'ok',
      service: 'Ask Leo',
      timestamp: new Date().toISOString(),
    };
  }

  // Which AI models power the app is private: admins only
  @ApiOperation({ summary: 'Get available AI models catalog (Admin only)' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('models')
  getModels(@Req() req: AuthenticatedRequest) {
    if (req.user?.role !== 'admin') throw new ForbiddenException();
    return {
      models: this.aiService.getAvailableModels(),
    };
  }

  // Routing / cost analytics. Admins only.
  @ApiOperation({ summary: 'Get LLM routing and token cost analytics (Admin only)' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('routing/stats')
  async getRoutingStats(
    @Req() req: AuthenticatedRequest,
    @Query('days', new DefaultValuePipe(7), ParseIntPipe) days: number,
  ) {
    if (req.user?.role !== 'admin') throw new ForbiddenException();
    return await this.tracker.stats(Math.min(Math.max(days, 1), 90));
  }

  // Remaining messages today (and Pro monthly budget) for the current guest / user
  @ApiOperation({ summary: 'Get remaining daily message quota and limits for current user or guest' })
  @UseGuards(OptionalJwtAuthGuard)
  @Get('usage')
  async getUsage(@Req() req: AuthenticatedRequest) {
    return await this.aiService.usage(req.user ?? undefined, req.ip);
  }

  // Rewrites the typed prompt to be clearer (the user decides whether to use it)
  @ApiOperation({ summary: 'Enhance and rewrite prompt for better AI response' })
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ short: { limit: 2, ttl: 1000 }, medium: { limit: 8, ttl: 60_000 }, long: { limit: 40, ttl: 60 * 60_000 } })
  @Post('enhance')
  @HttpCode(200)
  async enhance(@Body() dto: EnhancePromptDto, @Req() req: AuthenticatedRequest) {
    await this.aiService.useHelper('enhance', req.user ?? undefined, req.ip);
    return await this.aiService.enhancePrompt(dto.prompt, dto.history, dto.mode);
  }

  @ApiOperation({ summary: 'Standard non-streaming AI chat completion' })
  @UseGuards(OptionalJwtAuthGuard)
  @Post('chat')
  async chat(@Body() dto: ChatRequestDto, @Req() req: AuthenticatedRequest) {
    return await this.aiService.generateChat(dto, req.user ?? undefined, req.ip);
  }

  @ApiOperation({ summary: 'Stream AI chat, image, or video generation via Server-Sent Events (SSE)' })
  @ApiResponse({
    status: 200,
    description: 'Server-Sent Events text stream (text/event-stream)',
    content: {
      'text/event-stream': {},
    },
  })
  @UseGuards(OptionalJwtAuthGuard)
  @Post('chat/stream')
  async streamChat(
    @Body() dto: ChatRequestDto,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    // Validation, ownership and routing errors are thrown here, before SSE headers, so they keep a real HTTP status
    const prepared = await this.aiService.prepare(dto, req.user ?? undefined, req.ip);

    // Stop generating (and paying for) tokens once the client goes away
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abortController.abort();
    });
    // ...and once a newer message in the same chat comes in, even if the close never arrives
    const releaseChat = this.aiService.claimChat(prepared.conversationId, abortController);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Request-Id', prepared.track.requestId);
    res.flushHeaders?.();

    const send = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      // A picture or video request streams its progress and the file; everything else a text answer
      const events =
        'image' in prepared
          ? this.aiService.streamImage(prepared, abortController.signal)
          : 'video' in prepared
            ? this.aiService.streamVideo(prepared, abortController.signal)
            : this.aiService.streamChat(prepared, abortController.signal);
      for await (const event of events) {
        if (event.type === 'title') {
          send({ title: event.title });
        } else if (event.type === 'meta') {
          const { type: _type, ...meta } = event;
          send({ meta });
        } else if (event.type === 'reasoning') {
          send({ reasoning: event.content });
        } else if (event.type === 'status') {
          send({ status: event.status, ...(event.label ? { label: event.label } : {}), ...(event.gif ? { gif: true } : {}) });
        } else if (event.type === 'sources') {
          send({ sources: event.sources });
        } else if (event.type === 'images') {
          send({ images: event.images });
        } else if (event.type === 'videos') {
          send({ videos: event.videos });
        } else if (event.type === 'truncated') {
          send({ truncated: true });
        } else {
          send({ chunk: event.content });
        }
      }
      send({ done: true, conversationId: prepared.conversationId, ...(prepared.conversationId ? { messageId: prepared.replyId } : {}) });
    } catch (error: unknown) {
      const message =
        error instanceof HttpException ? error.message : 'Something went wrong. Please try again.';
      send({ error: message });
    } finally {
      releaseChat();
      res.end();
    }
  }
}
