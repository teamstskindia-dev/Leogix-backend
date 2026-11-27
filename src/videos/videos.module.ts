import { Logger, Module } from '@nestjs/common';
import { VideoGenerationService } from './video-generation.service.js';
import { VideoQualityService } from './video-quality.service.js';
import { VideoAnalyticsService } from './video-analytics.service.js';
import { VideoIntelligenceService } from './video-intelligence.service.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG } from './video-intelligence.config.js';
import { VIDEO_MODEL_OVERRIDE_WARNINGS } from './video-models.js';

/**
 * Video creation in chat (OpenRouter Video API), with model routing, a quality check of each clip,
 * one cost-limited retry and analytics. LlmModule and PrismaModule are global.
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
    VideoQualityService,
    VideoGenerationService,
    VideoIntelligenceService,
  ],
  exports: [VideoGenerationService, VideoIntelligenceService, VideoAnalyticsService],
})
export class VideosModule {}
