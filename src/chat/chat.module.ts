import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller.js';
import { ChatService } from './chat.service.js';
import { UploadsModule } from '../uploads/uploads.module.js';

@Module({
  // Deleting a chat also deletes its files from storage
  imports: [UploadsModule],
  controllers: [ChatController],
  providers: [ChatService],
  exports: [ChatService],
})
export class ChatModule {}
