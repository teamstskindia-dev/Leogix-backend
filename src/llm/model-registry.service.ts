import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MODEL_CATALOG } from './config/model-catalog.js';
import { ROUTING_CONFIG, type RoutingConfig } from './config/routing.config.js';
import { OPENROUTER_SETTINGS, type OpenRouterSettings } from './openrouter.settings.js';
import type { ModelSpec, RegisteredModel, TaskType } from './llm.types.js';

interface LiveModelData {
  inputPerMTok: number;
  outputPerMTok: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export const MODEL_CATALOG_TOKEN = Symbol('MODEL_CATALOG');

/**
 * Model registry = curated catalog (capabilities, quality) + live OpenRouter data
 * (pricing, context, availability). Live data is refreshed in the background; when it is
 * missing or stale, estimates use fallback prices multiplied by a safety factor so we
 * never pretend a guess is exact.
 */
@Injectable()
export class ModelRegistryService implements OnModuleInit {
  private readonly logger = new Logger(ModelRegistryService.name);
  private live = new Map<string, LiveModelData>();
  private liveFetchedAt = 0;
  private refreshing: Promise<void> | null = null;
  // Circuit breaker: models that just failed with a rate limit / outage are skipped until this time
  private cooldownUntil = new Map<string, number>();
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);
  now: () => number = () => Date.now();

  constructor(
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
    @Inject(OPENROUTER_SETTINGS) private readonly settings: OpenRouterSettings,
    @Inject(MODEL_CATALOG_TOKEN) private readonly catalog: ModelSpec[] = MODEL_CATALOG,
  ) {}

  onModuleInit() {
    void this.refresh();
  }

  private isLiveFresh() {
    return this.liveFetchedAt > 0 && this.now() - this.liveFetchedAt < this.config.pricingTtlMs;
  }

  /** Pull current pricing/context from OpenRouter's public models endpoint. Never throws. */
  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const res = await this.fetchImpl(`${this.settings.baseUrl}/models`, {
          headers: this.settings.apiKey ? { Authorization: `Bearer ${this.settings.apiKey}` } : {},
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { data?: any[] };
        const next = new Map<string, LiveModelData>();
        for (const m of body.data ?? []) {
          const input = Number(m?.pricing?.prompt);
          const output = Number(m?.pricing?.completion);
          // OpenRouter uses negative prices for meta-routers; skip anything unusable
          if (!m?.id || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
          next.set(m.id, {
            inputPerMTok: input * 1e6,
            outputPerMTok: output * 1e6,
            contextWindow: Number(m.context_length) || undefined,
            maxOutputTokens: Number(m.top_provider?.max_completion_tokens) || undefined,
          });
        }
        if (next.size === 0) throw new Error('empty model list');
        this.live = next;
        this.liveFetchedAt = this.now();
        const missing = this.catalog.filter((c) => !next.has(c.id)).map((c) => c.id);
        this.logger.log(`Loaded live pricing for ${next.size} OpenRouter models`);
        if (missing.length) this.logger.warn(`Catalog models not offered by OpenRouter: ${missing.join(', ')}`);
      } catch (err: any) {
        this.logger.warn(`Could not refresh OpenRouter pricing (${err?.message}); using fallback/stale prices`);
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private toRegistered(spec: ModelSpec): RegisteredModel {
    const liveData = this.live.get(spec.id);
    const fresh = this.isLiveFresh();
    const overrides = this.config.evaluationOverrides[spec.id] ?? {};
    const quality = { ...spec.quality, ...overrides } as Record<TaskType, number>;

    const pricing = liveData
      ? {
          inputPerMTok: liveData.inputPerMTok,
          outputPerMTok: liveData.outputPerMTok,
          source: fresh ? ('live' as const) : ('stale' as const),
          fetchedAt: this.liveFetchedAt,
        }
      : { ...spec.fallbackPricing, source: 'fallback' as const };

    return {
      ...spec,
      quality,
      contextWindow: liveData?.contextWindow ?? spec.contextWindow,
      maxOutputTokens: Math.min(liveData?.maxOutputTokens ?? spec.maxOutputTokens, spec.maxOutputTokens),
      pricing,
      // Only mark unavailable when we have a fresh live list that no longer contains the model
      available:
        spec.enabled &&
        !this.config.disabledModels.includes(spec.id) &&
        (!fresh || !!liveData) &&
        !this.isCoolingDown(spec.id),
    };
  }

  /** Rate-limited / failing recently (see markUnhealthy), so routing skips it for a while. */
  isCoolingDown(id: string) {
    const until = this.cooldownUntil.get(id);
    if (!until) return false;
    if (this.now() >= until) {
      this.cooldownUntil.delete(id);
      return false;
    }
    return true;
  }

  /** Temporarily take a model out of routing after it was rate-limited or unavailable. */
  markUnhealthy(id: string, reason: string) {
    // Free endpoints that are busy usually stay busy for a while: rest them longer
    const ms = this.config.unhealthyCooldownMs * (id.endsWith(':free') ? 5 : 1);
    if (ms <= 0) return;
    this.cooldownUntil.set(id, this.now() + ms);
    this.logger.warn(`Cooling down ${id} for ${Math.round(ms / 1000)}s (${reason})`);
  }

  /** All registered models with merged live data. Triggers a background refresh when stale. */
  getModels(): RegisteredModel[] {
    if (!this.isLiveFresh() && !this.refreshing) void this.refresh();
    return this.catalog.map((spec) => this.toRegistered(spec));
  }

  getModel(id: string): RegisteredModel | undefined {
    const spec = this.catalog.find((m) => m.id === id);
    return spec ? this.toRegistered(spec) : undefined;
  }

  /** Price used for estimates: exact when live, padded by the safety factor otherwise. */
  effectivePricing(model: RegisteredModel) {
    const factor = model.pricing.source === 'live' ? 1 : this.config.stalePricingSafetyFactor;
    return {
      inputPerMTok: model.pricing.inputPerMTok * factor,
      outputPerMTok: model.pricing.outputPerMTok * factor,
    };
  }

  /** Cost from actual token counts at the model's (unpadded) current price. */
  computeCost(model: RegisteredModel, inputTokens: number, outputTokens: number): number {
    return (inputTokens * model.pricing.inputPerMTok + outputTokens * model.pricing.outputPerMTok) / 1e6;
  }
}
