import type { TaskType } from '../llm/llm.types.js';
import { mentionsPictures, refusesMedia } from '../images/image-intent.js';
import { mentionsVideo } from '../videos/video-intent.js';
import { asksAboutLeo } from './identity-guard.js';
import {
  ABOUT_LEO_PROMPT,
  ATTACHED_FILES_PROMPT,
  CODING_PROMPT,
  CORE_SYSTEM_PROMPT,
  FILES_PROMPT,
  MATHS_PROMPT,
  MEDIA_PROMPT,
  SLIDES_PROMPT,
} from './models.js';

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

const aboutMedia = (text: string) => mentionsPictures(text) || mentionsVideo(text) || refusesMedia(text);

/**
 * The system prompt for this message: the part every answer needs, then the rules for coding,
 * written/downloadable files, maths, media, attached files and introducing Leo only when the message
 * (or the chat it follows up on) needs them. The first part is always the same text, so it stays
 * cached across chats.
 */
export function systemPromptParts(p: {
  taskType: TaskType;
  /** The user's latest message. */
  text: string;
  /** The chat before it, as the model gets it. */
  history?: { role: string; content: string }[];
  /** A verified Sudoku answer comes with the message. */
  sudoku?: boolean;
  /** The chat has files the user attached. */
  hasFiles?: boolean;
  /** A presentation to make or change (wantsSlides). */
  slides?: boolean;
}): { core: string; extras?: string } {
  const earlier = (p.history ?? []).slice(0, -1);
  const reply = earlier.findLast((m) => m.role === 'assistant')?.content ?? '';
  const previousAsk = earlier.findLast((m) => m.role === 'user')?.content ?? '';
  const extras = [
    (CODING_TASKS.includes(p.taskType) || CODING_WORDS.test(p.text) || CODE_BLOCK.test(reply)) && CODING_PROMPT,
    p.slides ? SLIDES_PROMPT : (FILES_TASKS.includes(p.taskType) || FILES_WORDS.test(p.text) || FILE_BLOCK.test(reply)) && FILES_PROMPT,
    (MATHS_TASKS.includes(p.taskType) || p.sudoku || MATHS_WORDS.test(p.text)) && MATHS_PROMPT,
    // "can you make videos?", "image mat banao", a follow-up to a picture request, or media Leo made earlier
    (aboutMedia(p.text) || aboutMedia(previousAsk) || earlier.some((m) => m.content.includes('[Leo created a '))) && MEDIA_PROMPT,
    p.hasFiles && ATTACHED_FILES_PROMPT,
    asksAboutLeo(p.text) && ABOUT_LEO_PROMPT,
  ].filter((s): s is string => !!s);
  return { core: CORE_SYSTEM_PROMPT, extras: extras.length ? extras.join('\n\n') : undefined };
}
