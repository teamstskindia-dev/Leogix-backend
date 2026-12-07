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
const DEFAULT_REALISTIC_AVOID = ['cgi', '3d render', 'cartoon', 'plastic skin', 'low resolution'];

export function adaptVideoRequest(model: VideoModel, prompt: string, audio: boolean, requirements?: VideoRequirements): AdaptedVideoRequest {
  const userAvoid = (requirements?.avoid ?? []).filter(Boolean);
  const isRealistic = requirements?.style === 'realistic' || requirements?.style === 'cinematic';
  const avoid = userAvoid.length > 0 ? userAvoid : (isRealistic ? DEFAULT_REALISTIC_AVOID : []);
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

/**
 * Automatically enriches raw user requests into single-beat dynamic climax shots.
 * Real users type short phrases ("mouse hitting six", "car racing in rain", "girl dancing").
 * Video diffusion models need direct action and cinematography framing to show explosive motion.
 */
export function smartCinematicEnhancer(rawPrompt: string, requirements?: VideoRequirements): string {
  let prompt = rawPrompt
    .replace(/^\s*(?:please\s+)?(?:create|make|generate|produce|render|animate|show(?:\s+me)?|give(?:\s+me)?)\s+(?:an?\s+)?(?:video|clip|reel|animation|short|gif)?\s*(?:of|showing|where|about)?\s*/i, '')
    .trim();
  if (!prompt) prompt = rawPrompt.trim();

  const isRealistic = !requirements?.style || requirements.style === 'realistic' || requirements.style === 'cinematic';

  // Cricket / Batting / Six
  if (/\b(?:cricket|six|sixer|batsman|batting)\b/i.test(prompt)) {
    if (!/\b(?:swing|impact|hit|mid-swing|soaring|exploding)\b/i.test(prompt)) {
      prompt = `${prompt}, dynamic slow-motion sports action shot mid-swing powerfully connecting with the cricket ball, the ball soaring high into the sky over the boundary with motion blur, grand stadium floodlights`;
    }
  } else if (/\b(?:football|soccer|goal|kick)\b/i.test(prompt)) {
    if (!/\b(?:kick|mid-air|strike|impact)\b/i.test(prompt)) {
      prompt = `${prompt}, dynamic explosive kick with motion blur, the ball curving through the air towards the goal net, stadium lights`;
    }
  } else if (/\b(?:race|racing|drift|drifting|car chase)\b/i.test(prompt)) {
    if (!/\b(?:motion blur|asphalt|tire smoke)\b/i.test(prompt)) {
      prompt = `${prompt}, high speed dynamic tracking shot with motion blur, tire smoke on asphalt, dramatic cinematic lighting`;
    }
  } else if (/\b(?:dance|dancing|dancer)\b/i.test(prompt)) {
    if (!/\b(?:fluid|graceful|motion|choreograph)\b/i.test(prompt)) {
      prompt = `${prompt}, fluid energetic dance movement, beautiful body motion with natural flow, cinematic studio lighting`;
    }
  }

  // Camera direction if selected in requirements
  if (requirements?.camera && requirements.camera !== 'auto') {
    const cam = requirements.camera.toLowerCase();
    if (!new RegExp(cam, 'i').test(prompt)) {
      const moves: Record<string, string> = {
        dolly: 'cinematic dolly push camera motion towards the subject',
        drone: 'FPV drone aerial tracking camera shot',
        orbit: '360 degree rotational orbit camera movement',
        pan: 'smooth horizontal panning camera shot tracking the action',
        static: 'steady locked-off tripod camera shot with natural subject motion',
      };
      if (moves[cam]) prompt = `${prompt}, ${moves[cam]}`;
    }
  }

  // Visual style & realism
  if (isRealistic && !/\b(?:35mm|arri|lens|cinematic lighting|photorealistic)\b/i.test(prompt)) {
    prompt = `${prompt}, 35mm cinematic film aesthetic, volumetric lighting, natural depth of field, crisp realistic textures`;
  }

  return prompt;
}
