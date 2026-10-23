import { samplingFor, samplingParams } from './sampling.js';

describe('task-based sampling', () => {
  it('uses the fixed values for each kind of task', () => {
    expect(samplingFor('coding')).toEqual({ temperature: 0.2, topP: 0.1 });
    expect(samplingFor('debugging')).toEqual({ temperature: 0.2, topP: 0.1 });
    expect(samplingFor('reasoning')).toEqual({ temperature: 0.1, topP: 0.1 });
    expect(samplingFor('mathematical')).toEqual({ temperature: 0.1, topP: 0.1 });
    expect(samplingFor('logical')).toEqual({ temperature: 0.1, topP: 0.1 });
    expect(samplingFor('general')).toEqual({ temperature: 0.6, topP: 0.85 });
    expect(samplingFor('casual')).toEqual({ temperature: 0.6, topP: 0.85 });
    expect(samplingFor('writing')).toEqual({ temperature: 0.7, topP: 0.9 });
  });

  it('sends nothing to reasoning models, which reject or ignore sampling settings', () => {
    expect(samplingParams({ reasoning: true, family: 'gpt-oss' }, 'coding')).toEqual({});
  });

  it('sends temperature and top_p to other models; Claude gets temperature only', () => {
    expect(samplingParams({ reasoning: false, family: 'qwen' }, 'coding')).toEqual({ temperature: 0.2, topP: 0.1 });
    expect(samplingParams({ reasoning: false, family: 'claude' }, 'writing')).toEqual({ temperature: 0.7, topP: undefined });
  });

  it('lets an explicit request temperature override the task default', () => {
    expect(samplingParams({ reasoning: false, family: 'gemini' }, 'general', 0.3)).toEqual({ temperature: 0.3, topP: 0.85 });
  });
});
