export interface OpenRouterSettings {
  apiKey?: string;
  baseUrl: string;
  appUrl?: string;
  appName: string;
}

export const OPENROUTER_SETTINGS = Symbol('OPENROUTER_SETTINGS');

export function loadOpenRouterSettings(env: Record<string, string | undefined> = process.env): OpenRouterSettings {
  return {
    apiKey: env.OPENROUTER_API_KEY || undefined,
    baseUrl: (env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
    appUrl: env.OPENROUTER_APP_URL || undefined,
    appName: env.OPENROUTER_APP_NAME || 'Leogix AI',
  };
}
