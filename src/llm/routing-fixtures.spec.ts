// Shared factory for routing tests. Named *.spec.ts so the production build excludes it.
import { loadRoutingConfig } from './config/routing.config.js';
import { MODEL_CATALOG } from './config/model-catalog.js';
import { loadOpenRouterSettings } from './openrouter.settings.js';
import { ModelRegistryService } from './model-registry.service.js';
import { PromptClassifierService } from './layers/prompt-classifier.service.js';
import { FamilySelectorService } from './layers/family-selector.service.js';
import { VersionSelectorService } from './layers/version-selector.service.js';
import { CostOptimizerService } from './layers/cost-optimizer.service.js';
import { LlmRouterService } from './llm-router.service.js';
import type { ModelSpec } from './llm.types.js';

// Routing tests exercise Leo's own four layers unless they turn the Auto Router on
export function makeRoutingStack(env: Record<string, string> = {}, catalog: ModelSpec[] = MODEL_CATALOG) {
  const config = loadRoutingConfig({ ROUTER_ENGINE: 'leo', ...env });
  const settings = loadOpenRouterSettings({ OPENROUTER_API_KEY: 'test-key' });
  const client = {
    isConfigured: () => true,
    complete: vi.fn(),
    stream: vi.fn(),
  };
  const registry = new ModelRegistryService(config, settings, catalog);
  // Offline by default: pricing falls back to catalog prices (with safety factor)
  registry.fetchImpl = vi.fn().mockRejectedValue(new Error('offline')) as any;
  const classifier = new PromptClassifierService(config, client as any);
  const families = new FamilySelectorService(config);
  const versions = new VersionSelectorService(config, registry);
  const optimizer = new CostOptimizerService(config);
  const router = new LlmRouterService(registry, classifier, families, versions, optimizer, config);
  return { config, client, registry, classifier, families, versions, optimizer, router };
}

export const SYSTEM_TOKENS = 500;

export function userMsg(content: string) {
  return { role: 'user' as const, content };
}

describe('routing fixtures', () => {
  it('builds a routing stack over the full catalog', () => {
    const { registry } = makeRoutingStack();
    expect(registry.getModels().length).toBe(MODEL_CATALOG.length);
  });
});
