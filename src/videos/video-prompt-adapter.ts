import type { VideoModel } from './video-models.js';
import type { VideoRequirements } from './video-router.js';

/** The model-specific part of a /videos request: the prompt as this model gets it, plus optional fields. */
export interface AdaptedVideoRequest {
  prompt: string;
  // Fields only some models accept; dropped and the job sent again if the API rejects them (400)
  optional: Record<string, unknown>;
  // The same prompt with any passthrough negative prompt written into it instead, for that resend
  promptWithoutOptional: string;
}

/** "No text, no people." for the things to leave out the prompt does not already exclude. */
function inlineExclusions(prompt: string, avoid: string[]): string {
  const missing = avoid.filter((a) => !new RegExp(String.raw`\b(?:no|without|avoid\w*|exclud\w*)\b[^.]{0,40}${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(prompt));
  if (!missing.length) return prompt;
  const sentence = missing.map((a) => `no ${a.replace(/^(?:no|not|without)\s+/i, '')}`).join(', ');
  return `${prompt.replace(/\s+$/, '')}${/[.!?]$/.test(prompt.trim()) ? '' : '.'} ${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/**
 * Writes the request for one model from the planner's prompt. Only what the provider documents is
 * used (OpenRouter Video API, Nov 2026):
 * - Veo takes a real negative prompt through provider passthrough
 *   (provider.options["google-vertex"].parameters.negativePrompt), so things to avoid go there and
 *   are not named in the prompt itself (naming them can make a model draw them).
 * - Grok, Seedance and Wan have no negative prompt: exclusions are written into the prompt
 *   ("no people, no text"), the form OpenRouter's own examples use.
 * - generate_audio is sent explicitly (false for a silent clip) to every model that lists it, so a
 *   model whose default is "with sound" does not make, and bill, sound nobody asked for.
 */
export function adaptVideoRequest(model: VideoModel, prompt: string, audio: boolean, requirements?: VideoRequirements): AdaptedVideoRequest {
  const avoid = (requirements?.avoid ?? []).filter(Boolean);
  const optional: Record<string, unknown> = {};
  if (model.audioParam) optional.generate_audio = audio && model.audio;
  const inline = inlineExclusions(prompt, avoid);
  if (model.negativePromptProvider && avoid.length) {
    optional.provider = { options: { [model.negativePromptProvider]: { parameters: { negativePrompt: avoid.join(', ') } } } };
    return { prompt, optional, promptWithoutOptional: inline };
  }
  return { prompt: inline, optional, promptWithoutOptional: inline };
}

/**
 * The prompt for a retry: the same prompt, with the instructions the checked clip missed restated
 * first and made specific. Nothing else changes, so what came out right stays right.
 */
export function retryPrompt(prompt: string, fixes: string[]): string {
  const clean = [...new Set(fixes.map((f) => f.trim().replace(/[.\s]+$/, '')).filter(Boolean))].slice(0, 4);
  if (!clean.length) return prompt;
  // Restated even when the prompt already says it: the model missed it, so it goes first
  return `${clean.map((f) => `${f}.`).join(' ')} ${prompt}`.slice(0, 3000);
}
