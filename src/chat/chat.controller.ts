import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ChatService } from './chat.service.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import {
  CreateConversationDto,
  MessageFeedbackDto,
  SearchConversationsDto,
  UpdateConversationDto,
} from './dto/conversation.dto.js';

// Saved chat history is an account feature (like ChatGPT): guests can chat, but nothing is stored
@Controller('chat')
@UseGuards(JwtAuthGuard)
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Get('conversations')
  async getAllConversations(@Req() req: AuthenticatedRequest) {
    return await this.chatService.getAllConversations(req.user!.id);
  }

  // Finds chats by title or by anything said in them, newest first
  @Throttle({ short: { limit: 10, ttl: 1000 }, medium: { limit: 60, ttl: 60_000 } })
  @Get('search')
  async search(@Query() query: SearchConversationsDto, @Req() req: AuthenticatedRequest) {
    return await this.chatService.searchConversations(req.user!.id, query.q, query.days);
  }

  @Post('conversations')
  async createConversation(@Body() body: CreateConversationDto, @Req() req: AuthenticatedRequest) {
    return await this.chatService.createConversation(req.user!.id, body);
  }

  @Get('conversations/:id')
  async getConversation(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return await this.chatService.getConversation(id, req.user!.id);
  }

  @Patch('conversations/:id')
  async updateConversation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateConversationDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return await this.chatService.updateConversation(id, req.user!.id, body);
  }

  @Put('conversations/:id/messages/:messageId/feedback')
  async setFeedback(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() body: MessageFeedbackDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return await this.chatService.setFeedback(id, messageId, req.user!.id, body.rating);
  }

  @Delete('conversations/:id')
  async deleteConversation(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return await this.chatService.deleteConversation(id, req.user!.id);
  }
}
