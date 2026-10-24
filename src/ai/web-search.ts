import type { TaskType } from '../llm/llm.types.js';

/**
 * Decides when an answer needs fresh information from the web (news, prices, scores, weather,
 * "latest" anything). Each search costs a little (about $0.001 with Parallel fast), so ordinary questions, writing and
 * coding tasks don't search unless the user asks for it.
 */

// The user explicitly asks to look something up
const ASKS_TO_SEARCH = new RegExp(
  [
    String.raw`\b(search|google|look\s*up|browse|check online|web pe|web par|internet pe|internet par|internet se|online check|search kar(?:o|ke|ke batao)?|dhoondh(?:o|kar)?)\b`,
    // "scan the internet", "check the web", "find online", "from the internet"
    String.raw`\b(scan|check|find|look|go|surf)\b.{0,15}\b(the )?(internet|web|online)\b`,
    String.raw`\b(on|from|across) the (internet|web)\b`,
  ].join('|'),
  'i',
);

// Recent happenings in tech and the world ("recent php vulnerability", "bug in the news last
// month"): a lookup even when the rules call the task debugging or coding
const RECENT = /\b(recent(ly)?|latest|newest|this (week|month|year)|last (week|month|few (days|weeks|months))|in (the )?news|news (me|mein|main)|abhi aaya|haal hi)\b/i;
const NEWSWORTHY = new RegExp(
  [
    String.raw`\b(cve(-\d+)?|vulnerabilit(y|ies)|security (flaw|bug|issue|advisory|patch|update)|exploit(s|ed)?|zero[- ]day|0[- ]day|breach|hack(ed)?|outage|release[sd]?|version|launch(ed)?|announce(d|ment)?)\b`,
    // Something that hit many people: "put most php apps at risk", "affected millions"
    String.raw`\b(at risk|majority of|millions of|most (sites|websites|apps|servers|users)|affect(s|ed|ing)? (most|many|millions|all))\b`,
    String.raw`\b(in (the )?news|news (me|mein|main))\b`,
  ].join('|'),
  'i',
);
// About the user's own project ("my recent release crashes"): that's debugging, not news
const OWN_WORK = /\b(my|our|mera|meri|mere|hamara|hamari|this code|in this)\b/i;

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
  if (NOT_A_LOOKUP.test(t)) return false;
  if (RECENT.test(t) && NEWSWORTHY.test(t) && !OWN_WORK.test(t)) return true;
  if (!SEARCH_TASKS.includes(taskType)) return false;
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

/** The model has the search tool and decides itself (no keyword rule asked for a search). */
export const WEB_ON_DEMAND_GUIDE = `You have a web search tool for this message. Decide yourself whether to use it:
- Search when the answer depends on anything that may have changed or happened after your training: news and current events, recent or latest releases, versions, bugs, vulnerabilities, CVEs, outages, prices, rates, scores, results, schedules, laws and policies, or anything "recent", "this week/month/year" or "in the news". Also search whenever the user asks you to search, check online or look something up, in any words or language.
- Don't search for timeless knowledge, explanations of concepts, coding help on the user's own code, writing, maths or casual chat.
- When you search, answer from the results with dates and versions, and say if the results don't cover something.
- Never tell the user you can't browse or search the internet.`;

/** No search is possible for this message (daily allowance used up): answer anyway, honestly. */
export const WEB_UNAVAILABLE_GUIDE = `Live web search isn't available for this message. If the question needs current information, still give the most useful answer from what you know, say clearly that it may be out of date and from when your knowledge is, and name where to check the latest (official site, release notes, CVE database). Don't refuse and don't just send the user elsewhere.`;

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
