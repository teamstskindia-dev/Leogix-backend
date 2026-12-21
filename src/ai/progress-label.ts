import type { TaskType } from '../llm/llm.types.js';

/**
 * What the page shows while Leo works on an answer, like Claude's "Thinking…": bare typing dots
 * for 10-30 seconds looked stuck (Dec 2026). Short, present tense, no trailing dots (the page adds
 * the animation). Says only what is really happening.
 */
export function progressLabel(p: { sudoku?: boolean; slides?: boolean; files?: (string | undefined)[]; taskType?: TaskType }): string {
  if (p.sudoku) return 'Solving your Sudoku';
  if (p.slides) return 'Making your slides';
  const files = (p.files ?? []).filter(Boolean);
  if (files.includes('image')) return files.length > 1 ? 'Looking at your images' : 'Looking at your image';
  if (files.length) return files.length > 1 ? 'Reading your files' : 'Reading your file';
  switch (p.taskType) {
    case 'coding':
      return 'Writing the code';
    case 'debugging':
      return 'Finding the bug';
    case 'mathematical':
    case 'logical':
    case 'reasoning':
      return 'Working it out';
    case 'writing':
      return 'Writing';
    case 'summarization':
      return 'Summarizing';
    case 'research':
    case 'technical_analysis':
      return 'Researching';
    default:
      return 'Thinking';
  }
}
