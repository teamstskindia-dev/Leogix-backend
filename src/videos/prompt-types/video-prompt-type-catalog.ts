/**
 * Video prompt types: the kinds of clip people ask for, and how good each video model is at each.
 *
 * The same design as the text and image prompt types (src/llm/prompt-types,
 * src/images/prompt-types): this file is the source of the `video_models`, `video_prompt_types` and
 * `video_prompt_type_models` tables. On startup VideoPromptTypeService writes changed entries to the
 * database and embeds each type's family, name, description and examples (pgvector). For each video
 * request the closest types are found, their model scores combined, and the router puts the
 * highest-scoring model the plan can afford (and that can make the clip) first.
 *
 * Scores (0-10) are not from a benchmark sheet (there is none for these five models yet): each type
 * says what matters for it (`needs`, weights over the model ratings in video-models.ts) and a model's
 * score is its weighted rating x2. So VIDEO_MODEL_OVERRIDES (ratings changed without a deploy) and a
 * new model change every type's ranking at once, with one source of truth for how good a model is.
 *
 * Rules (checked by video-prompt-type-catalog.spec.ts):
 * - ids are unique and stable (they are the database ids)
 * - every type has a description, 3+ examples (English and Hinglish, the way users type) and needs
 * - every type ranks every new-clip model; the edit model is never in a type
 */
import { VIDEO_MODEL_LIST, VIDEO_RATING_KEYS, type VideoModel } from '../video-models.js';
import type { VideoNeed, VideoStyle } from '../video-router.js';

export interface VideoPromptTypeSpec {
  // Number in the catalog (stable: it is the database id)
  id: number;
  family: string;
  name: string;
  // The look this kind of clip usually has (shown to the planner as a hint, stored for the admin)
  style: VideoStyle;
  description: string;
  examples: string[];
  // What matters for this kind of clip: weight per rating (any positive numbers; relative)
  needs: Partial<Record<VideoNeed, number>>;
}

export interface VideoPromptTypeModel {
  id: string;
  // How good the model is at this kind of clip (0-10)
  score: number;
}

// A photo the user attached is being animated: this type always counts (as editing does for pictures)
export const ANIMATE_PHOTO_TYPE_ID = 41;

const T = (
  id: number,
  family: string,
  name: string,
  style: VideoStyle,
  description: string,
  examples: string[],
  needs: Partial<Record<VideoNeed, number>>,
): VideoPromptTypeSpec => ({ id, family, name, style, description, examples, needs });

export const VIDEO_PROMPT_TYPES: VideoPromptTypeSpec[] = [
  // ---------- Everyday & People ----------
  T(1, 'Everyday & People', 'Everyday life scene', 'realistic', 'Real people doing ordinary things at home, in a market, park or street.',
    ['ek aadmi balcony mein chai pi raha hai', 'a woman walking her dog in the park', 'old man reading newspaper on a bench'],
    { realism: 3, motion: 3, adherence: 2 }),
  T(2, 'Everyday & People', 'Person talking / dialogue', 'realistic', 'One or more people speaking: to the camera, to each other, a news anchor or a vlog, with lip-sync.',
    ['a girl saying good morning to the camera', 'do dost chai ki dukaan pe cricket ke baare mein baat kar rahe hain', 'news anchor reading the headlines in Hindi'],
    { audio: 3, realism: 2, motion: 2, adherence: 2 }),
  T(3, 'Everyday & People', 'Office & work scene', 'realistic', 'People at work: an office, a hospital, a classroom, a shop or a factory.',
    ['corporate office scene with employees working on laptops', 'doctor checking a patient in a clinic', 'teacher teaching students in a classroom'],
    { realism: 3, adherence: 3, motion: 2, detail: 1 }),
  T(4, 'Everyday & People', 'Indian street & city life', 'realistic', 'Busy Indian streets, markets, stations and traffic.',
    ['busy Mumbai local train station', 'old Delhi market in the evening', 'auto rickshaw on a crowded road'],
    { realism: 3, detail: 2, motion: 2, adherence: 2 }),
  T(5, 'Everyday & People', 'Food & cooking', 'realistic', 'Cooking, pouring and close-ups of food and drinks.',
    ['pouring hot chai into a glass, close up', 'chef cooking biryani in a big pot', 'cheese pull from a hot pizza slice'],
    { realism: 3, detail: 3, motion: 2, cinematic: 1 }),
  T(6, 'Everyday & People', 'Kids & family moments', 'realistic', 'Children, parents and grandparents together at home or outside.',
    ['grandmother telling a story to kids at night', 'baby taking first steps', 'family having dinner together'],
    { realism: 3, motion: 3, adherence: 2 }),
  T(7, 'Everyday & People', 'Vehicles & driving', 'realistic', 'Cars, bikes, trains and people driving or riding.',
    ['old man driving a car on a highway', 'bike ride through the mountains', 'train passing a village at sunset'],
    { realism: 3, motion: 3, adherence: 2, cinematic: 1 }),

  // ---------- Nature & Animals ----------
  T(8, 'Nature & Animals', 'Pets & farm animals', 'realistic', 'Cats, dogs, cows and other pets or farm animals doing something.',
    ['a cat playing with a ball of wool', 'puppy running on the beach', 'gaay khet mein ghaas kha rahi hai'],
    { realism: 3, motion: 3, adherence: 2 }),
  T(9, 'Nature & Animals', 'Wildlife', 'realistic', 'Wild animals in nature, documentary style.',
    ['tiger walking through the jungle', 'eagle catching a fish from a lake', 'jungle mein sher daudta hua'],
    { realism: 3, motion: 3, cinematic: 2, detail: 2 }),
  T(10, 'Nature & Animals', 'Nature & landscape', 'cinematic', 'Mountains, forests, beaches, sunrises and other scenery.',
    ['sunrise over the Himalayas', 'waterfall in a green forest', 'beach waves at sunset'],
    { cinematic: 3, realism: 3, detail: 2, motion: 1 }),
  T(11, 'Nature & Animals', 'Weather & elements', 'realistic', 'Rain, storms, snow, fire, water and wind.',
    ['rain falling on a window at night', 'thunderstorm over the city', 'snow falling in a pine forest'],
    { realism: 3, motion: 3, detail: 2 }),

  // ---------- Action & Sports ----------
  T(12, 'Action & Sports', 'Sports', 'realistic', 'Cricket, football and other sports being played.',
    ['boys playing cricket in a narrow gully', 'football player scoring a goal', 'batsman hits a six in a stadium'],
    { motion: 4, realism: 3, adherence: 2 }),
  T(13, 'Action & Sports', 'Action & stunts', 'cinematic', 'Chases, fights, jumps and other fast action.',
    ['car chase through city streets', 'superhero jumping between buildings', 'fight scene in the rain'],
    { motion: 4, cinematic: 3, realism: 2 }),
  T(14, 'Action & Sports', 'Dance & performance', 'realistic', 'Dancing and stage performances.',
    ['girl doing kathak dance on stage', 'bhangra dance at a wedding', 'street dancer breakdancing'],
    { motion: 4, realism: 3, audio: 1 }),

  // ---------- Ads & Products ----------
  T(15, 'Ads & Products', 'Product ad', 'cinematic', 'A commercial for a product: packshots, rotating products, splashes, studio light.',
    ['perfume bottle rotating on a black background', 'smartphone ad with a splash of water', 'mere product ka ad bana do'],
    { cinematic: 3, detail: 3, realism: 2, adherence: 2 }),
  T(16, 'Ads & Products', 'Food & restaurant promo', 'cinematic', 'A promo for a restaurant, cafe or dish.',
    ['burger ad with a sizzling patty', 'cafe promo video for instagram', 'restaurant ka promotional video'],
    { detail: 3, cinematic: 3, realism: 2 }),
  T(17, 'Ads & Products', 'Fashion & model shoot', 'cinematic', 'Models, outfits and fashion shoots.',
    ['model walking on a ramp in a saree', 'fashion shoot in slow motion', 'man in a suit posing in a studio'],
    { cinematic: 3, realism: 3, detail: 2 }),
  T(18, 'Ads & Products', 'Real estate & interior', 'cinematic', 'Walkthroughs of homes, offices and buildings.',
    ['walkthrough of a modern living room', 'luxury villa tour', 'new office interior tour'],
    { cinematic: 3, detail: 3, realism: 2, motion: 1 }),
  T(19, 'Ads & Products', 'Logo & title reveal', 'stylised', 'A logo, brand name or channel intro appearing with an effect.',
    ['logo reveal animation for my brand', 'company name appearing with sparkles', 'intro for my youtube channel'],
    { adherence: 3, detail: 3, cinematic: 2 }),

  // ---------- Cinematic & Travel ----------
  T(20, 'Cinematic & Travel', 'Drone & aerial shot', 'cinematic', 'Aerial and drone views of places.',
    ['drone shot over Goa beach', 'aerial view of a city at night', 'drone shot flying over mountains'],
    { cinematic: 4, detail: 2, motion: 1, realism: 1 }),
  T(21, 'Cinematic & Travel', 'Travel & famous places', 'cinematic', 'Landmarks, cities and travel destinations.',
    ['Taj Mahal at sunrise', 'walking through the streets of Paris', 'Kerala backwaters houseboat'],
    { cinematic: 3, realism: 3, detail: 2 }),
  T(22, 'Cinematic & Travel', 'Movie scene & trailer', 'cinematic', 'A dramatic film scene or trailer: thriller, horror, drama.',
    ['movie trailer of a detective in the rain', 'dramatic scene in a village', 'horror scene in an old haveli'],
    { cinematic: 4, realism: 2, motion: 2, adherence: 2 }),
  T(23, 'Cinematic & Travel', 'Slow motion', 'cinematic', 'Slow-motion close-ups of drops, splashes, hair and small moments.',
    ['slow motion water drop', 'slow motion hair flip', 'balloon popping in slow motion'],
    { motion: 3, detail: 3, cinematic: 2 }),
  T(24, 'Cinematic & Travel', 'Sci-fi & futuristic', 'cinematic', 'Spaceships, robots, future cities and visual effects.',
    ['spaceship landing on Mars', 'futuristic city with flying cars', 'robot walking in the rain'],
    { cinematic: 3, detail: 2, adherence: 2, motion: 2 }),

  // ---------- Events & Festivals ----------
  T(25, 'Events & Festivals', 'Wedding & invitation', 'cinematic', 'Wedding films and invitation videos.',
    ['wedding invitation video', 'shaadi ka invitation video bana do', 'couple walking around the mandap'],
    { cinematic: 3, realism: 2, detail: 2, adherence: 2 }),
  T(26, 'Events & Festivals', 'Festival & celebration', 'realistic', 'Diwali, Holi, birthdays, parties and other celebrations.',
    ['Diwali night with diyas and fireworks', 'Holi colours in slow motion', 'birthday party with a cake'],
    { realism: 2, cinematic: 2, motion: 2, detail: 2 }),
  T(27, 'Events & Festivals', 'Greeting & wishes', 'cinematic', 'Short wishes: birthday, good morning, festival or new year greetings.',
    ['happy birthday wish video for my sister', 'good morning video with flowers', 'new year wishes video'],
    { adherence: 3, cinematic: 2, detail: 2 }),

  // ---------- Speech & Sound ----------
  T(28, 'Speech & Sound', 'Music video & singing', 'realistic', 'Someone singing or playing an instrument, or a clip made around music.',
    ['a man singing on a rooftop at sunset', 'girl playing guitar and singing', 'music video with dancing'],
    { audio: 4, motion: 2, realism: 2 }),
  T(29, 'Speech & Sound', 'Narration & explainer', 'realistic', 'A clip that explains or teaches something, often with a voice-over.',
    ['explain how rain forms with visuals', 'educational video about the solar system', 'voiceover explaining my product'],
    { adherence: 3, audio: 3, detail: 2 }),
  T(30, 'Speech & Sound', 'Ambience & ASMR', 'realistic', 'Calm scenes made for their sound: rain, fire, cafe, waves.',
    ['rain sounds in a forest', 'campfire crackling at night', 'cafe ambience with soft music'],
    { audio: 3, realism: 3, motion: 1 }),

  // ---------- Animation ----------
  T(31, 'Animation', 'Anime', 'animation', 'Japanese anime style.',
    ['anime girl standing in the rain', 'anime fight scene', 'Studio Ghibli style village'],
    { animation: 5, motion: 2, adherence: 1 }),
  T(32, 'Animation', 'Cartoon for kids', 'animation', '2D cartoons and kids’ stories.',
    ['cartoon rabbit dancing', 'kids cartoon story of a lion and a mouse', 'bacchon ke liye cartoon video'],
    { animation: 5, adherence: 2, audio: 1 }),
  T(33, 'Animation', '3D animation (Pixar-style)', 'animation', 'Pixar-like 3D animated characters and scenes.',
    ['pixar style boy playing football', '3d animated cute robot', '3d cartoon character waving'],
    { animation: 4, detail: 2, motion: 2 }),
  T(34, 'Animation', 'Claymation & stop motion', 'animation', 'Clay, paper and stop-motion looks.',
    ['claymation snail race', 'stop motion paper craft city', 'clay figure dancing'],
    { animation: 4, detail: 2, adherence: 2 }),
  T(35, 'Animation', 'Mascot & character', 'animation', 'A brand mascot or a cartoon character that acts or talks.',
    ['our company mascot waving', 'talking cartoon character', 'cute mascot dancing for an ad'],
    { animation: 4, adherence: 2, audio: 2 }),

  // ---------- Art Styles ----------
  T(36, 'Art Styles', 'Painting in motion', 'stylised', 'Watercolour, oil painting or famous art styles that move.',
    ['watercolour village scene moving', 'oil painting of the sea coming alive', 'Van Gogh starry night animated'],
    { animation: 3, adherence: 2, detail: 2, cinematic: 1 }),
  T(37, 'Art Styles', 'Pixel art & retro game', 'stylised', 'Pixel art, 8-bit and retro video game scenes.',
    ['pixel art character running', 'retro 8-bit game scene', 'arcade style spaceship shooter'],
    { animation: 4, adherence: 2 }),
  T(38, 'Art Styles', 'Fantasy & surreal', 'stylised', 'Dragons, magic, dreamlike and impossible scenes.',
    ['dragon flying over a castle', 'floating islands in the sky', 'magical forest with glowing trees'],
    { cinematic: 3, detail: 2, adherence: 2, animation: 1 }),
  T(39, 'Art Styles', 'Vintage & old film', 'cinematic', 'Black and white, old film, VHS and retro looks.',
    ['black and white 1950s street scene', 'old film look of a steam train', 'vintage VHS home video'],
    { cinematic: 3, realism: 2, adherence: 2 }),
  T(40, 'Art Styles', 'Abstract & motion graphics', 'stylised', 'Abstract shapes, loops and backgrounds.',
    ['abstract colourful shapes moving', 'looping background for a presentation', 'neon lines animation'],
    { animation: 2, detail: 2, adherence: 2, cinematic: 1 }),

  // ---------- From a photo ----------
  T(ANIMATE_PHOTO_TYPE_ID, 'From a photo', 'Animate a photo', 'realistic', 'The user’s own picture brought to life: the clip starts from it.',
    ['is photo ko animate karo', 'make this picture move', 'bring my old photo to life'],
    { realism: 3, motion: 3, adherence: 2 }),
];

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** A model's score for a kind of clip (0-10): its ratings (0-5) weighted by the type's needs, x2. */
export function videoTypeScore(model: Pick<VideoModel, 'ratings'>, needs: VideoPromptTypeSpec['needs']): number {
  const entries = VIDEO_RATING_KEYS.map((k) => [k, needs[k] ?? 0] as const).filter(([, w]) => w > 0);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  if (!total) return 0;
  return round((entries.reduce((s, [k, w]) => s + w * model.ratings[k], 0) / total) * 2, 2);
}

/** Every new-clip model for this type, best first (equal scores: the cheaper per second, then faster). */
export function videoTypeModels(t: Pick<VideoPromptTypeSpec, 'needs'>, models: VideoModel[] = VIDEO_MODEL_LIST): VideoPromptTypeModel[] {
  return models
    .map((m) => ({ m, score: videoTypeScore(m, t.needs) }))
    .sort((a, b) => b.score - a.score || a.m.usdPerSecond - b.m.usdPerSecond || a.m.seconds - b.m.seconds)
    .map(({ m, score }) => ({ id: m.id, score }));
}

/** What is embedded for a type: its family too, as names like "Sports" mean little alone. */
export function videoPromptTypeText(t: Pick<VideoPromptTypeSpec, 'family' | 'name' | 'description' | 'examples'>): string {
  return `Video, ${t.family}: ${t.name}. ${t.description}\nExamples:\n${t.examples.map((e) => `- ${e}`).join('\n')}`;
}
