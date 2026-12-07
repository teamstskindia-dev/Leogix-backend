import type { PromptClassification, ValidationOutcome } from './llm.types.js';

export interface ValidationResult {
  outcome: ValidationOutcome;
  // Hard failures justify a fallback call; soft ones are only recorded
  hardFailure: boolean;
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : text).trim();
}

/**
 * Cheap, deterministic checks only — no judge model. Hard failures (empty answer, broken
 * JSON when JSON was asked for) may trigger one bounded fallback; everything else is logged.
 */
export function validateResponse(
  content: string,
  finishReason: string | null,
  c: PromptClassification,
): ValidationResult {
  if (!content.trim()) return { outcome: 'empty', hardFailure: true };

  if (c.responseFormat === 'json') {
    try {
      JSON.parse(extractJson(content));
    } catch {
      return { outcome: 'invalid_json', hardFailure: true };
    }
  }

  if (finishReason === 'length') return { outcome: 'truncated', hardFailure: false };
  // Stopped by the gateway because it was looping; what came before the loop is kept
  if (finishReason === 'repetition') return { outcome: 'repetitive', hardFailure: false };

  if (c.codingRequired && c.taskType === 'coding' && c.complexity !== 'low' && !/```|`[^`]+`/.test(content)) {
    return { outcome: 'missing_code', hardFailure: false };
  }

  return { outcome: 'passed', hardFailure: false };
}
