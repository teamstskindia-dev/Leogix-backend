// Greetings and small talk: "hi", "hii", "hello leo", "kese ho", "hi bhai kaise ho?", "good morning 😊",
// "thank you so much", "bye". They need no knowledge, chat history or tools, so they get a short prompt
// instead of the full one (which alone cost ~1,400 input tokens for a "hi", Dec 2026).
// Anything else in the message ("hi, write a poem", "kaise ho sakta hai ye") makes it a normal message.

const GREETING_PHRASES = [
  // English
  'h+i+e*', 'h+y+', 'h+e+y+a*', 'h+e+l+o+', 'hlo+', 'hola', 'yo+', 'sup', 'wa+s+u+p+', 'whats ?up', 'whats new',
  'good (?:morning|afternoon|evening|night|day)', 'gm', 'gn',
  'how (?:are|r) (?:you|u|ya)(?: doing)?', 'hru', 'hows it going', 'how is it going', 'how (?:you|u) doing', 'how do you do',
  'thanks?', 'thank (?:you|u)', 'thanku', 'thankyou', 'thx', 'ty', 'good ?bye', 'bye+', 'see (?:you|ya)', 'tata',
  // Hinglish
  'namaste', 'namaskar', 'namaskaar', 'salaam', 'salam', 'pranam', 'ram ram',
  '(?:kaise|kese|kaisey|kaisay|kesy|kesay|kaisa|kesa|kaisi|kesi) (?:ho|hai|hain|hu|hoon)',
  'kya (?:haal|hal)(?: chaal| chal)?(?: hai| hain)?', 'kya chal raha hai', 'sab (?:badhiya|badiya|theek|thik)(?: hai)?',
  'shukriya', 'dhanyavaad', 'dhanyawad',
  // Devanagari
  'नमस्ते', 'नमस्कार', 'हेलो', 'हाय', 'कैसे हो', 'कैसे हैं', 'धन्यवाद', 'शुक्रिया',
].join('|');

// Words around a greeting that don't make it a question: who it's for, "aur", "so much"
const FILLER = [
  'there', 'dude', 'bro', 'bhai', 'bhaiya', 'buddy', 'friend', 'dost', 'dear', 'sir', 'madam', 'mam', 'maam', 'ji',
  'yaar', 'yar', 'all', 'everyone', 'guys', 'team', 'leo', 'ask leo', 'leogix', 'again', 'aap', 'ap', 'tum', 'tu',
  'aur', 'and', 'so much', 'a lot', 'very much',
].join('|');

// At least one greeting; fillers before, between or after. Input is normalized to single spaces first.
const GREETING_MESSAGE = new RegExp(`^(?:(?:${FILLER}) )*(?:${GREETING_PHRASES})(?: (?:${GREETING_PHRASES}|${FILLER}))*$`, 'u');

/** True when the whole message is a greeting / small talk (emoji and punctuation allowed). */
export function isGreeting(text: string): boolean {
  if (!text || text.length > 80) return false;
  const normalized = text
    .toLowerCase()
    .replace(/['’]/g, '') // "what's up" → "whats up"
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{200D}/gu, ' ')
    .replace(/[!?.,;:~"…()*_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return GREETING_MESSAGE.test(normalized);
}

/** For a greeting, only what Leo should call the user ("User's name is Asha.", "Wants to be called 'buddy'."). */
export function nameMemories<T extends { content: string }>(memories: T[]): T[] {
  return memories.filter((m) => /\b(name|called)\b/i.test(m.content));
}

// What Leo calls the user, the way the memory writes it ("User's name is Asha.", "Wants to be called 'buddy'."),
// not other names ("Company name is TSK.")
const NAME_MEMORY = /\buser'?s (?:first |full |nick)?name\b|\bto be called\b/i;

/** Everything Leo remembers except what to call the user: mid-chat Leo said the name in almost every reply (26 Dec 2026). */
export function withoutNameMemories<T extends { content: string }>(memories: T[]): T[] {
  return memories.filter((m) => !NAME_MEMORY.test(m.content));
}

// The user asks about their name or what Leo remembers about them: "mera naam kya hai", "what's my name",
// "tumhe kya yaad hai", "what do you know about me", "main kaun hoon"
const ABOUT_THEM = new RegExp(
  [
    String.raw`\bmy (?:nick ?)?name\b|\bcall me\b|\bwho am i\b|\bremember me\b`,
    String.raw`\b(?:do|did|can) (?:you|u) (?:know|remember) (?:me|my|who i am)\b|\bwhat (?:do|did) (?:you|u) (?:know|remember) about me\b`,
    String.raw`\bmera (?:naam|name)\b|\bmujhe (?:kya|kis naam se) (?:bulate|bulaoge|bulaogi|kehte|bolte)\b|\bmain kaun (?:hoon|hu|hun)\b`,
    String.raw`\b(?:kya|kuch) yaad (?:hai|h|he)\b|\byaad hai (?:kya|na)\b|\bmere (?:baare|bare) (?:mein|me|mai) (?:kya|kuch)\b|\bmujhe (?:jaante|jante|pehchante|pehchaante) (?:ho|hai)\b`,
    'मेरा नाम|याद है|मैं कौन',
  ].join('|'),
  'i',
);

/** True when the message asks about the user's own name or what Leo remembers about them. */
export function asksAboutThem(text: string): boolean {
  return ABOUT_THEM.test(text);
}
