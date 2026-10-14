import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiService } from './ai.service.js';
import { ConversationMemoryService } from './conversation-memory.service.js';

@Module({
  controllers: [AiController],
  providers: [AiService, ConversationMemoryService],
  exports: [AiService],
})
export class AiModule {}
