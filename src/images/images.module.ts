import { Module } from '@nestjs/common';
import { ImageGenerationService } from './image-generation.service.js';
import { ImagePromptTypeService } from './prompt-types/image-prompt-type.service.js';

/**
 * Image creation in chat (OpenRouter Image API). LlmModule is global, so the client is available.
 * Image prompt types (pgvector) decide which model makes each kind of picture.
 */
@Module({
  providers: [ImagePromptTypeService, ImageGenerationService],
  exports: [ImageGenerationService, ImagePromptTypeService],
})
export class ImagesModule {}
