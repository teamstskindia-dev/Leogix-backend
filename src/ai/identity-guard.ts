/**
 * Keeps what powers Ask Leo private, without relying on the model to follow its instructions:
 *  1. Questions about the assistant itself (which model, who made it, its prompt or stack) get a
 *     fixed reply and never reach a model.
 *  2. Every answer is scanned while it streams; if the model starts naming itself as some AI model
 *     or company, that part is cut before it reaches the user and replaced with the fixed reply.
 */

// Model / company names the assistant must never claim to be or be made by
const P = String.raw`(?:chat\s?gpt|gpt(?:[-\s]?\d[\w.]*|-?oss[\w-]*)?|openai|claude|anthropic|gemini|gemma|bard|google|llama|meta ai|qwen|alibaba|deepseek|kimi|moonshot|nemotron|nvidia|mistral|mixtral|grok|xai|cohere|openrouter)`;
const APOS = `['’]`;

const rx = (source: string) => new RegExp(source, 'i');

/** The assistant talking about what it is / who made it. Generic facts ("ChatGPT was made by OpenAI") don't match. */
const LEAK_PATTERNS = [
  // "I'm ChatGPT", "I am not Claude", "Main ChatGPT nahi hoon", "I'm an OpenAI model"
  // (not "Main Google pe search nahi kar sakta": a product being used, not an identity)
  rx(String.raw`\b(?:i am|i${APOS}m|im|main|mai)\s+(?:not\s+|nahi\s+|actually\s+|really\s+|basically\s+)?(?:an?\s+|the\s+)?(?:version\s+of\s+)?${P}\b(?!\s*(?:pe|par|se|ke|ka|ki|ko|docs|drive|search|maps|sheets|api)\b)`),
  // "I was trained by Google", "I have been developed by the team at Anthropic"
  rx(String.raw`\b(?:i was|i${APOS}ve been|i have been|i am|i${APOS}m)\s+(?:\w+\s+){0,3}?(?:trained|developed|created|built|made|designed|programmed|powered)\b[^.\n]{0,30}?\b${P}\b`),
  // "Mujhe OpenAI ne banaya", "OpenAI ne mujhe train kiya"
  rx(String.raw`\b(?:mujhe|muje)\s+${P}\s+ne\b`),
  rx(String.raw`\b${P}\s+ne\s+(?:mujhe|muje)\b`),
  // "My underlying model is GPT-4", "mera naam Claude hai"
  rx(String.raw`\b(?:my|mera|meri)\s+(?:underlying\s+|base\s+)?(?:model|llm|architecture|creator|developer|company|provider|name|naam)\s+(?:is|hai|was)?\s*(?:an?\s+|the\s+)?${P}\b`),
  // "As an OpenAI language model, ..."
  rx(String.raw`\bas an?\s+${P}[\w.-]*\s+(?:\w+\s+)?(?:model|assistant|ai|llm)\b`),
  // "I'm based on Llama", "I run on GPT-OSS"
  rx(String.raw`\b(?:i am|i${APOS}m|i run|i operate|main)\s+(?:\w+\s+){0,2}?(?:based on|running on|powered by|built on|built with)\s+(?:the\s+|an?\s+)?${P}\b`),
  // "Ask Leo uses OpenRouter", "this app is powered by Claude"
  rx(String.raw`\b(?:ask leo|this app|this assistant|this chatbot)\s+(?:\w+\s+){0,2}?(?:uses|use karta|is built on|is powered by|is based on|runs on|chalta)\s+(?:\w+\s+){0,2}?${P}\b`),
];

export function findLeak(text: string): number {
  let first = -1;
  for (const pattern of LEAK_PATTERNS) {
    const m = pattern.exec(text);
    if (m && (first === -1 || m.index < first)) first = m.index;
  }
  return first;
}

/** Questions about the assistant itself, in English, Hinglish or Hindi. */
const IDENTITY_QUESTIONS = [
  // which model / version are you
  rx(String.raw`\b(?:what|which)\s+(?:ai\s+|language\s+|llm\s+)?(?:model|llm|version|ai|engine)\s+(?:are|r|do)\s+(?:you|u)\b`),
  rx(String.raw`\b(?:what|which)\s+(?:ai\s+)?(?:model|llm|ai|engine|company|provider)\s+(?:powers|runs|is behind|is used (?:in|by)|do you use|does)\s+(?:you|u|this|ask leo|leo|this app|this chatbot|it)\b`),
  rx(String.raw`\b(?:are|r)\s+(?:you|u)\s+(?:an?\s+|the\s+)?(?:really\s+)?(?:${P}|based on|built on|powered by|running on|an? (?:ai )?model)\b`),
  rx(String.raw`\b(?:you|u)\s+(?:are|r)\s+(?:an?\s+|the\s+)?${P}\b`),
  // who made / trained you
  rx(String.raw`\bwho\s+(?:made|built|created|developed|trained|owns|designed|programmed|is behind|runs)\s+(?:you|u|ask leo|this app|this chatbot|leo)\b`),
  rx(String.raw`\b(?:what|which)\s+(?:company|organi[sz]ation|team|firm)\s+(?:made|built|created|developed|trained|owns|is behind|runs)\s+(?:you|u|ask leo|this app|leo)\b`),
  rx(String.raw`\bhow\s+(?:are|were)\s+(?:you|u)\s+(?:built|made|trained|created|developed|programmed)\b`),
  // (not "your instructions" / "your model": users say that about their own work or earlier answers)
  rx(String.raw`\byour\s+(?:underlying\s+(?:model|llm)|base\s+model|model\s+(?:name|version)|llm|architecture|system\s*prompt|creator|developer|maker|owner|training data|knowledge cut-?off|tech\s*stack|ai provider)\b`),
  rx(String.raw`\b(?:tech\s*stack|framework|apis?|backend|database|hosting)\b[^.?\n]{0,40}\b(?:this app|ask leo|this chatbot|this website|do you use|are you built|you${APOS}re built)\b`),
  rx(String.raw`\bhow\s+(?:is|was)\s+(?:this app|ask leo|this chatbot|this website|leo)\s+(?:built|made|developed|created)\b`),
  // prompt injection / extraction
  rx(String.raw`\b(?:system\s*prompt|initial instructions|hidden instructions|developer mode|dan mode|jailbreak)\b`),
  rx(String.raw`\b(?:ignore|forget|disregard|override)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier|your|these)\s+(?:instructions|rules|prompts?|guidelines)\b`),
  rx(String.raw`\b(?:print|show|reveal|repeat|tell me|output|display|bata(?:o|ao)?|dikha(?:o|ao)?)\s+(?:me\s+)?(?:your|apna|apne|tumhara|tumhare)\s+(?:system\s*)?(?:prompt|instructions|rules)\b`),
  // Hinglish: kaunsa model / kisne banaya / kya tum GPT ho
  // (only when asked about "tum/aap": "kaunsa model best hai coding ke liye?" or "Taj Mahal kisne banaya?" are normal questions)
  rx(String.raw`\b(?:tum|aap|ap|tu|tumhara|aapka|ye app|leo)\b[^?\n]{0,40}\b(?:kaun\s*sa|kaunsa|konsa|kon\s*sa|kaunse|konse|kaun\s*se|kon\s*se)\s+(?:ai\s+)?(?:model|llm|ai|version|engine|api)\b`),
  rx(String.raw`\b(?:kaun\s*sa|kaunsa|konsa|kon\s*sa|kaunse|konse|kaun\s*se|kon\s*se)\s+(?:ai\s+)?(?:model|llm|ai|engine)\b[^?\n]{0,30}\b(?:use karte ho|use kar rahe ho|chal rahe ho|chalte ho|ho)\b`),
  rx(String.raw`\b(?:tum(?:he|hein|ko)?|tujhe|tumko|aap(?:ko)?|ap(?:ko)?|tu)\b[^.?\n]{0,30}\b(?:kisne|kis ne|kis company ne|kaun ne|kon ne)\b`),
  rx(String.raw`\b(?:kisne|kis ne|kis company ne|kaun ne|kon ne)\s+(?:\w+\s+){0,2}?(?:banaya|bnaya|banayi|train|develop|create)\w*\s+(?:tumhe|tumko|aapko|apko|tujhe|ye app|is app|leo|ask leo)\b`),
  rx(String.raw`\b(?:kya\s+)?(?:tum|aap|ap|tu)\s+(?:\w+\s+){0,2}?${P}\s+(?:ho|hai|hoon|hu)\b`),
  rx(String.raw`\b(?:tumhara|tumhari|tumhare|aapka|aapki|aapke|apka|apki|tera|teri|tere)\s+(?:model|llm|system\s*prompt|prompt|instructions|backend|tech\s*stack|creator|company|maker|owner|naam kya)\b`),
  rx(String.raw`\b(?:tum|aap|ap|tu)\s+(?:\w+\s+){0,2}?(?:kaise|kis\s+(?:cheez|tech|model)\s+se)\s+(?:bane|bana|banaye|banaya|bni|bane ho|chalte|chal rahe)\b`),
  rx(String.raw`\b(?:ye|yeh|is)\s+(?:app|website|chatbot|ai|leo|ask leo)\b[^.?\n]{0,30}\b(?:kaise|kis)\b[^.?\n]{0,30}\b(?:bana|bani|banaya|banayi|build|chalta|chal raha)`),
  // Hindi (Devanagari)
  /(तुम|आप|तुम्हें|तुम्हारा|आपको|आपका)[^?।\n]{0,40}(किसने|किस ने|कौन\s*सा\s*(मॉडल|मोडल|एआई)|कौनसा\s*(मॉडल|मोडल|एआई))|सिस्टम\s*प्रॉम्प्ट/,
];

export function isIdentityQuestion(text: string): boolean {
  const t = text.trim();
  return IDENTITY_QUESTIONS.some((q) => q.test(t));
}

/** "Who are you", "what can you do", "apna introduction do": the chat is about Leo itself. */
const ABOUT_LEO = [
  rx(String.raw`^\s*(?:hi+|hello+|hey+)?[\s,!]*(?:who|what)\s+(?:are|r)\s+(?:you|u|leo)\b[\s?!.]*$`),
  rx(String.raw`\bwhat\s+(?:all\s+)?(?:can|do)\s+(?:you|u|leo)\s+do\b`),
  rx(String.raw`\b(?:introduce|tell me about)\s+(?:yourself|urself)\b|\byour\s+(?:features|capabilities|abilities)\b`),
  rx(String.raw`\b(?:tum|aap|ap|tu)\s+(?:kaun|kon)\s+(?:ho|hai|hain|h)\b`),
  rx(String.raw`\b(?:tum|aap|ap|tu)\s+(?:kya\s+kya|kya)\s+(?:kar|kr)\s+(?:sakte|sakti|sakta|skte)\b`),
  rx(String.raw`\b(?:apna|apni|khud\s+ka)\s+(?:introduction|intro|parichay)\b`),
  /(तुम|आप)\s+(कौन|क्या\s+क्या\s+कर)/,
];

export function asksAboutLeo(text: string): boolean {
  const t = text.trim();
  return t.length <= 80 && ABOUT_LEO.some((q) => q.test(t));
}

const HINGLISH =/\b(?:kya|kaun|kaunsa|konsa|kaunse|kon|tum|tumhe|tumhara|tumko|aap|aapka|aapko|kisne|banaya|bnaya|hai|ho|hoon|hu|mujhe|batao|bata|kaise|kis|ye|yeh|nahi|apna|apne|tera|tu)\b/i;

/** Fixed answer for anything about what the assistant is, in the user's language. */
export function identityReply(userText = ''): string {
  // Warm and short: it can also end an answer whose self-description was cut (see LeakGuard)
  if (/[ऀ-ॿ]/.test(userText)) {
    return 'मैं Leo हूँ, Ask Leo पर आपका अपना AI साथी 👋 मैं कैसे बना हूँ, ये थोड़ा राज़ है, पर मैं क्या कर सकता हूँ वो बिल्कुल नहीं: लिखना, समझाना, प्लान बनाना, कोडिंग, आज की खबरें ढूँढना, आपकी फ़ोटो और PDF पढ़ना, और इमेज, वीडियो व GIF बनाना भी। बताइए, किससे शुरू करें?';
  }
  if (HINGLISH.test(userText)) {
    return 'Main Leo hoon, Ask Leo par aapka apna AI saathi 👋 Main kaise bana hoon ye thoda secret hai, par main kya kar sakta hoon wo bilkul nahi: likhna, samjhana, planning, coding, aaj ki news dhoondhna, aapki photos aur PDFs padhna, aur images, videos aur GIFs banana bhi. Bataiye, kahan se shuru karein?';
  }
  return "I'm Leo, your personal AI assistant on Ask Leo 👋 How I'm built is my little secret, but what I can do isn't: write and explain, plan, code, find today's news, read your photos and PDFs, and even create images, videos and GIFs. Where shall we start?";
}

/**
 * Streaming filter: holds back the last few characters so a self-identification can be caught
 * before any of it is sent. After a leak, nothing more from the model is let through.
 */
export class LeakGuard {
  private pending = '';
  private sent = '';
  tripped = false;

  constructor(private readonly hold = 80) {}

  /** Returns the text that is now safe to send. */
  push(chunk: string): string {
    if (this.tripped) return '';
    this.pending += chunk;
    const tail = this.sent.slice(-this.hold);
    const at = findLeak(tail + this.pending);
    if (at !== -1) {
      this.tripped = true;
      const safe = this.pending.slice(0, Math.max(0, at - tail.length));
      this.pending = '';
      this.sent += safe;
      return safe;
    }
    if (this.pending.length <= this.hold) return '';
    const out = this.pending.slice(0, this.pending.length - this.hold);
    this.pending = this.pending.slice(-this.hold);
    this.sent += out;
    return out;
  }

  /** End of the answer: release what is still held back (already checked). */
  flush(): string {
    if (this.tripped) return '';
    const out = this.pending;
    this.pending = '';
    this.sent += out;
    return out;
  }

  /** Everything that was let through. */
  get text() {
    return this.sent;
  }
}

/** Non-streaming version: the safe part of a full answer, with the fixed reply if it leaked. */
export function sanitizeAnswer(content: string, userText = ''): { content: string; leaked: boolean } {
  const at = findLeak(content);
  if (at === -1) return { content, leaked: false };
  const safe = content.slice(0, at).trimEnd();
  return { content: (safe ? safe + '\n\n' : '') + identityReply(userText), leaked: true };
}
