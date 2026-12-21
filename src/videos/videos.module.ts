import { Logger, Module } from '@nestjs/common';
import { VideoGenerationService } from './video-generation.service.js';
import { VideoQualityService } from './video-quality.service.js';
import { VideoAnalyticsService } from './video-analytics.service.js';
import { VideoIntelligenceService } from './video-intelligence.service.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG } from './video-intelligence.config.js';
import { VIDEO_MODEL_OVERRIDE_WARNINGS } from './video-models.js';
import { VideoPromptTypeService } from './prompt-types/video-prompt-type.service.js';

/**
 * Video creation in chat (OpenRouter Video API), with model routing, a quality check of each clip,
 * one cost-limited retry and analytics. Video prompt types (pgvector, next to the text and image ones)
 * rank the models for each kind of clip. LlmModule and PrismaModule are global.
 */
@Module({
  providers: [
    {
      provide: VIDEO_INTELLIGENCE_CONFIG,
      useFactory: () => {
        for (const w of VIDEO_MODEL_OVERRIDE_WARNINGS) new Logger('VideosModule').warn(w);
        return loadVideoIntelligenceConfig();
      },
    },
    VideoAnalyticsService,
    VideoPromptTypeService,
    VideoQualityService,
    VideoGenerationService,
    VideoIntelligenceService,
  ],
  exports: [VideoGenerationService, VideoIntelligenceService, VideoAnalyticsService, VideoPromptTypeService],
})
export class VideosModule {}
