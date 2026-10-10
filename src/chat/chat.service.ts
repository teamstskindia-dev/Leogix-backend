import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_MODEL } from '../ai/models.js';
import { CreateConversationDto, UpdateConversationDto } from './dto/conversation.dto.js';

// Every query is scoped by userId, so a user can only ever see or touch their own conversations
@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  async getAllConversations(userId: string) {
    return await this.prisma.conversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 200,
      include: {
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            content: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async getConversation(id: string, userId: string) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, userId },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    return conversation;
  }

  async createConversation(userId: string, data: CreateConversationDto) {
    return await this.prisma.conversation.create({
      data: {
        title: data.title || 'New Chat',
        model: data.model || DEFAULT_MODEL,
        userId,
      },
    });
  }

  async updateConversation(id: string, userId: string, data: UpdateConversationDto) {
    const result = await this.prisma.conversation.updateMany({
      where: { id, userId },
      data: { title: data.title, model: data.model },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
    return await this.getConversationSummary(id);
  }

  async deleteConversation(id: string, userId: string) {
    const result = await this.prisma.conversation.deleteMany({
      where: { id, userId },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
    return { id, deleted: true };
  }

  private async getConversationSummary(id: string) {
    return await this.prisma.conversation.findUnique({ where: { id } });
  }
}
