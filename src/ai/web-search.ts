import type { TaskType } from '../llm/llm.types.js';

/**
 * Decides when an answer needs fresh information from the web (news, prices, scores, weather,
 * "latest" anything). Each search costs a little (about $0.001 with Parallel fast), so ordinary questions, writing and
 * coding tasks don't search unless the user asks for it.
 */

// The user explicitly asks to look something up
const ASKS_TO_SEARCH = /\b(search|google|look\s*up|browse|check online|web pe|web par|internet pe|internet par|online check|search kar(?:o|ke|ke batao)?|dhoondh(?:o|kar)?)\b/i;

// Clearly about something that changes over time: enough on its own
const LIVE_TOPIC = new RegExp(
  [
    String.raw`\b(latest|newest|breaking|trending|upcoming|news|headlines?|khabar|khabre|samachar|taaza|taza)\b`,
    String.raw`\b(weather|forecast|mausam|live score|scorecard|election results?|release date|ipl|world cup)\b`,
    String.raw`\b(stock|share|sensex|nifty|crypto|bitcoin|gold|silver|petrol|diesel|exchange rate|dollar rate|rupee)\b.{0,25}\b(price|rate|today|now|kya|kitna|kitne|bhav)\b`,
    String.raw`\b(who (?:won|is winning|is the (?:current|new))|kaun jeeta|kisne jeeta|kon jeeta|jeet gaya|jeeti)\b`,
  ].join('|'),
  'i',
);
// "today / now / aaj" only counts together with something that can be looked up
const NOW = /\b(today'?s?|tonight|right now|currently|current|as of now|this (?:week|month|year)|yesterday'?s?|aaj|aj|abhi|filhal|is hafte|is mahine|kal ka|kal ki|kal ke)\b/i;
const LOOKUP_THING = /\b(price|rate|bhav|daam|score|match|result|news|update|happening|status|weather|temperature|trend|market|hua|hui|huaa|ho raha|ho rahi|chal raha|chal rahi|kya chal|event|game|traffic)\b/i;

// Tasks where those words don't mean "look it up" ("write an email for today's meeting")
const NOT_A_LOOKUP = /\b(write|draft|compose|rewrite|translate|summari[sz]e this|fix|debug|code|function|script|likho|likh do|bana do|banao|translate karo)\b/i;
const SEARCH_TASKS: TaskType[] = ['general', 'research', 'casual', 'technical_analysis', 'summarization'];

export function needsWebSearch(text: string, taskType: TaskType): boolean {
  const t = text.trim();
  if (t.length < 4) return false;
  if (ASKS_TO_SEARCH.test(t) && !/\b(search (?:algorithm|bar|function|engine optimi[sz]ation)|binary search)\b/i.test(t)) return true;
  if (!SEARCH_TASKS.includes(taskType)) return false;
  if (NOT_A_LOOKUP.test(t)) return false;
  return LIVE_TOPIC.test(t) || (NOW.test(t) && LOOKUP_THING.test(t));
}

function validTimeZone(tz: string | undefined): string {
  if (!tz) return 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'Asia/Kolkata';
  }
}

/** "Wednesday, 15 October 2026, 5:42 pm (Asia/Kolkata)": lets the model answer date/time questions. */
export function currentDateLine(timeZone?: string, now = new Date()): string {
  const tz = validTimeZone(timeZone);
  const text = new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(now);
  return `Current date and time for the user: ${text} (${tz}).`;
}

/** "latest laravel and nestjs", "gold, silver aur petrol ka rate": more than one thing to look up. */
export function isMultiPart(text: string): boolean {
  return /\b(and|aur|vs\.?|versus|dono|both)\b|[,&]/i.test(text.replace(/\b(and so on|rock and roll)\b/gi, ''));
}

/** Extra instructions when the model gets web results. */
export const WEB_ANSWER_GUIDE = `This message needs current information, so use the web search results.
- If it asks about several things (e.g. the latest versions of two frameworks), search for each one and answer every part.
- Read the results carefully and write a well-analysed answer, like a good research assistant:
  1. Start with the direct answer in one or two sentences.
  2. Then the key facts, each with its date, number or version, newest first. Group related points under short headings when there is a lot.
  3. When comparing things, add a small table.
  4. End with a short "what this means" line when it helps the user decide or understand.
- Prefer official and reputable sources; if sources disagree, say so briefly.
- If a part isn't covered by the results, say so for that part and give what you know, marked as possibly outdated.
- Don't paste URLs or bracketed source markers into the text: the sources are shown to the user separately.`;
