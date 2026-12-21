/**
 * "create a man standing on truck roof": a scene to make, with no picture or video named. Leo asks
 * which one the user wants and makes that from the answer. Until 21 Dec 2026 these went to the
 * chat model, which answered that it couldn't make the picture.
 */

// "create …", "can you make …", "… bana do" (the intent model then decides it is a scene to show)
const MAKES_SOMETHING =
  /^\s*(?:(?:please|pls|plz|hey|hi|leo)[,!\s]+)*(?:(?:can|could|will|would)\s+you\s+)?(?:create|make|generate|draw|render|imagine|show\s+me)\b|\b(?:bana\w*|bna\w*)(?:\s+(?:do|dena|de|dijiye|dijie|ke\s+do|kar\s+do|kr\s+do))?\s*[.!?…]*\s*$|बना\S*\s*(?:दो|दीजिए|दें)?\s*[.!?…।]*\s*$/i;

/** A request to make something, which may be a scene to picture or film. */
export const makesSomething = (text: string) => MAKES_SOMETHING.test(text);

const QUESTIONS = {
  hindi: 'आप इसकी इमेज चाहते हैं या वीडियो? बस "इमेज" या "वीडियो" लिख दीजिए, मैं बना दूँगा।',
  hinglish: 'Aap iski image chahte ho ya video? Bas "image" ya "video" likh do, main bana dunga.',
  english: 'Would you like an image or a video of this? Just reply "image" or "video" and I\'ll make it.',
};
const HINGLISH = /\b(?:bana\w*|bna\w*|ek|ka|ki|ke|ko|hai|hain|ho|mujhe|chahiye|chaiye|dena|karo|kro|krdo|kardo|wala|wali|wale|pe|mein|aur|hue|hua|ladka|ladki)\b/i;

/** Leo's question, in the language of the message. */
export function mediaChoiceQuestion(text: string): string {
  if (/[ऀ-ॿ]/.test(text)) return QUESTIONS.hindi;
  return HINGLISH.test(text) ? QUESTIONS.hinglish : QUESTIONS.english;
}

/** Leo's last reply was that question. */
export const askedMediaChoice = (reply: string | undefined) => !!reply && Object.values(QUESTIONS).includes(reply.trim());

const VIDEO_ANSWER = /\b(?:videos?|vdo|vid|clip|reel|reels|movie|animation|animated)\b|वीडियो|विडियो/i;
const GIF_ANSWER = /\bgifs?\b|जीआईएफ|जिफ/i;
const IMAGE_ANSWER = /\b(?:images?|img|photos?|pics?|pictures?|picture|tasveer|tasvir|still|wallpaper|poster)\b|इमेज|फोटो|तस्वीर|चित्र/i;

/** What the answer to that question picks; undefined when it doesn't pick one ("dono", or something else). */
export function mediaChoice(answer: string): 'image' | 'video' | 'gif' | undefined {
  const gif = GIF_ANSWER.test(answer);
  const video = VIDEO_ANSWER.test(answer);
  const image = IMAGE_ANSWER.test(answer);
  if (gif && !image) return 'gif';
  if (video && !image) return 'video';
  if (image && !video && !gif) return 'image';
  return undefined;
}
