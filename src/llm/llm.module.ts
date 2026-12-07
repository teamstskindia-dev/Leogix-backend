import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { loadRoutingConfig, ROUTING_CONFIG, type RoutingConfig } from './config/routing.config.js';
import { MODEL_CATALOG } from './config/model-catalog.js';
import { FREE_MODEL_CATALOG } from './config/free-model-catalog.js';
import { loadOpenRouterSettings, OPENROUTER_SETTINGS } from './openrouter.settings.js';
import { OpenRouterClient } from './openrouter.client.js';
import { MODEL_CATALOG_TOKEN, ModelRegistryService } from './model-registry.service.js';
import { PromptClassifierService } from './layers/prompt-classifier.service.js';
import { FamilySelectorService } from './layers/family-selector.service.js';
import { VersionSelectorService } from './layers/version-selector.service.js';
import { CostOptimizerService } from './layers/cost-optimizer.service.js';
import { LlmRouterService } from './llm-router.service.js';
import { LlmGatewayService } from './llm-gateway.service.js';
import { UsageTrackerService } from './usage-tracker.service.js';
import { PromptTypeService } from './prompt-types/prompt-type.service.js';

// ConfigModule has already loaded .env into process.env when these factories run
const readEnv = (config: ConfigService) => new Proxy({}, { get: (_t, key: string) => config.get<string>(key) });

@Global()
@Module({
  providers: [
    { provide: ROUTING_CONFIG, inject: [ConfigService], useFactory: (c: ConfigService) => loadRoutingConfig(readEnv(c)) },
    { provide: OPENROUTER_SETTINGS, inject: [ConfigService], useFactory: (c: ConfigService) => loadOpenRouterSettings(readEnv(c)) },
    {
      provide: MODEL_CATALOG_TOKEN,
      inject: [ROUTING_CONFIG],
      // Paid mode can also use the free models for simple requests (see freeModels in the config)
      useFactory: (config: RoutingConfig) =>
        config.freeMode
          ? FREE_MODEL_CATALOG
          : config.freeModels.enabled
            ? [...MODEL_CATALOG, ...FREE_MODEL_CATALOG]
            : MODEL_CATALOG,
    },
    OpenRouterClient,
    ModelRegistryService,
    PromptClassifierService,
    FamilySelectorService,
    VersionSelectorService,
    CostOptimizerService,
    // Text prompt types in pgvector: synced on startup, matched per prompt by the router
    PromptTypeService,
    LlmRouterService,
    LlmGatewayService,
    UsageTrackerService,
  ],
  exports: [
    LlmRouterService,
    LlmGatewayService,
    UsageTrackerService,
    ModelRegistryService,
    OpenRouterClient,
    PromptTypeService,
    ROUTING_CONFIG,
    OPENROUTER_SETTINGS,
  ],
})
export class LlmModule {}
