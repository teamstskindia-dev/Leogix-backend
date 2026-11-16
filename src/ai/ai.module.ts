import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiService } from './ai.service.js';
import { ConversationMemoryService } from './conversation-memory.service.js';
import { UserMemoryService } from './user-memory.service.js';
import { TranscribeService } from './transcribe.service.js';
import { UploadsModule } from '../uploads/uploads.module.js';
import { ImagesModule } from '../images/images.module.js';
import { VideosModule } from '../videos/videos.module.js';
import { ProjectsModule } from '../projects/projects.module.js';

@Module({
  imports: [UploadsModule, ImagesModule, VideosModule, ProjectsModule],
  controllers: [AiController],
  providers: [AiService, ConversationMemoryService, UserMemoryService, TranscribeService],
  exports: [AiService],
})
export class AiModule {}
