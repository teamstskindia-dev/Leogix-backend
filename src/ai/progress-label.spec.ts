import { describe, expect, it } from 'vitest';
import { progressLabel } from './progress-label.js';

describe('progressLabel', () => {
  it('says what Leo is doing for the request', () => {
    expect(progressLabel({ sudoku: true, files: ['image'], taskType: 'mathematical' })).toBe('Solving your Sudoku');
    expect(progressLabel({ slides: true, taskType: 'writing' })).toBe('Making your slides');
    expect(progressLabel({ files: ['image'] })).toBe('Looking at your image');
    expect(progressLabel({ files: ['image', 'image'] })).toBe('Looking at your images');
    expect(progressLabel({ files: ['document'] })).toBe('Reading your file');
    expect(progressLabel({ taskType: 'coding' })).toBe('Writing the code');
    expect(progressLabel({ taskType: 'mathematical' })).toBe('Working it out');
    expect(progressLabel({ taskType: 'research' })).toBe('Researching');
    expect(progressLabel({ taskType: 'general' })).toBe('Thinking');
    expect(progressLabel({})).toBe('Thinking');
  });
});
