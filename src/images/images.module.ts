import { Module } from '@nestjs/common';
import { ImageCheckService } from './image-check.service.js';
import { ImageGenerationService } from './image-generation.service.js';
import { ImagePromptTypeService } from './prompt-types/image-prompt-type.service.js';

/**
 * Image creation in chat (OpenRouter Image API). LlmModule is global, so the client is available.
 * Image prompt types (pgvector) decide which model makes each kind of picture; each picture is
 * checked against the request before it is shown (ImageCheckService).
 */
@Module({
  providers: [ImagePromptTypeService, ImageGenerationService, ImageCheckService],
  exports: [ImageGenerationService, ImagePromptTypeService, ImageCheckService],
})
export class ImagesModule {}
