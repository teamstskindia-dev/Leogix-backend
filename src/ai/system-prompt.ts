import type { TaskType } from '../llm/llm.types.js';
import { CODING_PROMPT, CORE_SYSTEM_PROMPT, FILES_PROMPT, MATHS_PROMPT } from './models.js';

const CODING_TASKS: TaskType[] = ['coding', 'debugging', 'technical_analysis'];
const FILES_TASKS: TaskType[] = ['writing', 'summarization', 'research'];
const MATHS_TASKS: TaskType[] = ['mathematical', 'logical', 'reasoning'];

const CODING_WORDS =
  /```|\b(code|coding|program(ming)?|function|class|bug|error|exception|stack ?trace|debug|compile|html|css|javascript|typescript|js|ts|python|php|java|kotlin|swift|golang|rust|c\+\+|c#|sql|query|regex|api|json|script|website|web ?page|landing page|web ?app|component|react|next\.?js|node|laravel|django|flutter)\b/i;
const FILES_WORDS =
  /\b(e-?mail|mail|letter|application|essay|cover letter|resume|cv|post|caption|article|blog|story|poem|speech|notice|invoice|report|draft|excel|xlsx|sheets?|spreadsheet|csv|pdf|word|docx?|ppt|pptx|power ?point|presentation|slides?|download|file|table)\b/i;
const MATHS_WORDS =
  /sudoku|\d\s*[-+*/^×÷=]\s*\d|\d\s*%|\b(maths?|mathematics|solve|equation|integral|integrate|derivative|differentiate|probability|percent(age)?|calculate|formula|algebra|geometry|puzzle)\b/i;
// What Leo's last reply was: a code block, or a document/file block, makes a follow-up ("ek column aur
// add karo", "isme login bhi daalo") about the same thing
const FILE_BLOCK = /```(document|xlsx|csv|pdf|docx|pptx)\b/;
const CODE_BLOCK = /```(?!(document|xlsx|csv|pdf|docx|pptx)\b)[\w+#.-]+/;

/**
 * The system prompt for this message: the part every answer needs, then the rules for coding,
 * written/downloadable files and maths only when the message (or the reply it follows up on) needs
 * them. The first part is always the same text, so it stays cached across chats.
 */
export function systemPromptParts(p: {
  taskType: TaskType;
  /** The user's latest message. */
  text: string;
  /** Leo's reply before it, if any. */
  lastReply?: string;
  /** A verified Sudoku answer comes with the message. */
  sudoku?: boolean;
}): { core: string; extras?: string } {
  const reply = p.lastReply ?? '';
  const extras = [
    (CODING_TASKS.includes(p.taskType) || CODING_WORDS.test(p.text) || CODE_BLOCK.test(reply)) && CODING_PROMPT,
    (FILES_TASKS.includes(p.taskType) || FILES_WORDS.test(p.text) || FILE_BLOCK.test(reply)) && FILES_PROMPT,
    (MATHS_TASKS.includes(p.taskType) || p.sudoku || MATHS_WORDS.test(p.text)) && MATHS_PROMPT,
  ].filter((s): s is string => !!s);
  return { core: CORE_SYSTEM_PROMPT, extras: extras.length ? extras.join('\n\n') : undefined };
}
