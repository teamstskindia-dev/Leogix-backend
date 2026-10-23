import type { ModelSpec, TaskType } from './llm.types.js';

export interface Sampling {
  temperature: number;
  topP: number;
}

// Precise tasks get near-deterministic output; conversation and writing get a little variety
const CODING: Sampling = { temperature: 0.2, topP: 0.1 };
const REASONING: Sampling = { temperature: 0.1, topP: 0.1 };
const GENERAL: Sampling = { temperature: 0.6, topP: 0.85 };
const CREATIVE: Sampling = { temperature: 0.7, topP: 0.9 };

const BY_TASK: Record<TaskType, Sampling> = {
  coding: CODING,
  debugging: CODING,
  logical: REASONING,
  reasoning: REASONING,
  mathematical: REASONING,
  technical_analysis: REASONING,
  writing: CREATIVE,
  casual: GENERAL,
  general: GENERAL,
  summarization: GENERAL,
  research: GENERAL,
};

export function samplingFor(taskType: TaskType): Sampling {
  return BY_TASK[taskType] ?? GENERAL;
}

/**
 * What to send for one model. Reasoning models reject or ignore sampling settings, so they get
 * none. Claude models reject temperature and top_p together, so they get temperature only.
 * The Auto Router gets both: OpenRouter drops them for a picked model that doesn't support them.
 * `temperature` (from the request) overrides the task default.
 */
export function samplingParams(
  model: Pick<ModelSpec, 'reasoning' | 'family' | 'autoRouter'>,
  taskType: TaskType,
  temperature?: number,
): { temperature?: number; topP?: number } {
  if (model.reasoning && !model.autoRouter) return {};
  const s = samplingFor(taskType);
  return {
    temperature: temperature ?? s.temperature,
    topP: model.family === 'claude' ? undefined : s.topP,
  };
}
