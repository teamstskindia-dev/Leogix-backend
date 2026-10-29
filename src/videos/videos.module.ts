import { Module } from '@nestjs/common';
import { VideoGenerationService } from './video-generation.service.js';

/** Video creation in chat (OpenRouter Video API). LlmModule is global, so the client is available. */
@Module({
  providers: [VideoGenerationService],
  exports: [VideoGenerationService],
})
export class VideosModule {}
