import { Module } from '@nestjs/common';
import { ImageGenerationService } from './image-generation.service.js';

/** Image creation in chat (OpenRouter Image API). LlmModule is global, so the client is available. */
@Module({
  providers: [ImageGenerationService],
  exports: [ImageGenerationService],
})
export class ImagesModule {}
