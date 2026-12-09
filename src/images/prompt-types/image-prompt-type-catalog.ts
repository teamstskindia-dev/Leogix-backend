/**
 * Image prompt types and how good each image model is at each one.
 *
 * The same design as the text prompt types (src/llm/prompt-types): this file is the source of the
 * `image_models`, `image_prompt_types` and `image_prompt_type_models` tables. On startup
 * ImagePromptTypeService writes changed entries to the database and embeds each type's family,
 * name, description and examples (pgvector). For each picture request the closest types are found,
 * their scores combined, and the highest-scoring model the user's plan can afford makes it.
 *
 * Scores (0-10) come from the image model benchmark sheet (Dec 2026, 158 kinds of picture x 16
 * models). The sheet names some models OpenRouter doesn't offer; each column below says which
 * OpenRouter model stands in for it (`substitute`), chosen for the same strengths.
 *
 * Rules (checked by image-prompt-type-catalog.spec.ts):
 * - one score per benchmark column, every column a different model of image-models.ts
 * - each type ranks all its models, best first; the top five are its recommendations and their
 *   percentages add up to 100
 * - examples matter most for matching: real prompts, in English and Hinglish, the way users type
 */
import { IMAGE_MODEL_BY_ID, type ImageStyle } from '../image-models.js';

export interface BenchmarkColumn {
  // The model as the benchmark sheet names it
  benchmark: string;
  // The OpenRouter model that is scored with this column
  modelId: string;
  // Set when the benchmark model is not on OpenRouter: why this model stands in for it
  substitute?: string;
}

/** The sheet's columns, in its order. Each OpenRouter model appears once (no duplicates). */
export const BENCHMARK_COLUMNS: BenchmarkColumn[] = [
  { benchmark: 'GPT Image 2.6 Sunburst', modelId: 'openai/gpt-image-2.6-sunburst' },
  { benchmark: 'Nano Banana Pro / 2.1', modelId: 'google/gemini-nano-banana-2.1' },
  { benchmark: 'MAI-Image-2.7', modelId: 'microsoft/mai-image-2.7' },
  { benchmark: 'Grok Imagine Image 2.0', modelId: 'x-ai/grok-imagine-image-2.0' },
  {
    benchmark: 'Midjourney V8.2 / Niji 7',
    modelId: 'krea/krea-2-large',
    substitute: 'Midjourney has no API on OpenRouter; Krea 2 Large has the closest aesthetic: painterly, cinematic, textured art',
  },
  { benchmark: 'FLUX 3 Image', modelId: 'black-forest-labs/flux-3-image' },
  {
    benchmark: 'Ideogram 4.6',
    modelId: 'openai/gpt-image-2.6-flare',
    substitute: 'Ideogram is not on OpenRouter; GPT Image 2.6 Flare is as strong at typography, logos and text layouts',
  },
  { benchmark: 'Recraft V4.1', modelId: 'recraft/recraft-v4.1' },
  { benchmark: 'Seedream 5.5', modelId: 'bytedance-seed/seedream-5-5' },
  {
    benchmark: 'Reve 2.1',
    modelId: 'google/gemini-3.1-flash-image',
    substitute: 'Reve is not on OpenRouter; Nano Banana 2 shares its strengths: prompt adherence, layouts, UI mockups, world knowledge',
  },
  {
    benchmark: 'Adobe Firefly Image 5',
    modelId: 'bytedance-seed/seedream-5-0-pro',
    substitute: 'Firefly is not on OpenRouter; Seedream 5.0 Pro is a strong editor (outpainting, object and background edits) with a stock-photo look',
  },
  { benchmark: 'Qwen-Image 3.0 Pro', modelId: 'qwen/qwen-image-3-pro' },
  { benchmark: 'Meta Muse Image', modelId: 'meta/muse-image' },
  {
    benchmark: 'Kling Image 4.0',
    modelId: 'bytedance-seed/seedream-5-0-flash',
    substitute: 'Kling Image is not on OpenRouter; Seedream 5.0 Flash keeps characters consistent and suits fashion and storyboards',
  },
  {
    benchmark: 'Leonardo Lucid Origin',
    modelId: 'krea/krea-2-medium',
    substitute: 'Leonardo is not on OpenRouter; Krea 2 Medium is the closest general-purpose design model',
  },
  {
    benchmark: 'Stable Diffusion 3.5',
    modelId: 'black-forest-labs/flux-3-image-klein',
    substitute: 'Stable Diffusion 3.5 is not on OpenRouter; FLUX 3 Klein is the cheap open-weights model of the same class',
  },
];
export interface ImagePromptTypeModel {
  id: string;
  // How good the model is at this kind of picture (0-10, from the benchmark)
  score: number;
  // Percent among the type's five recommended models (they add up to 100); 0 for the others
  weight: number;
  // One of the type's top five
  recommended: boolean;
}
export interface ImagePromptTypeSpec {
  // Number in the benchmark sheet (stable: it is the database id)
  id: number;
  family: string;
  name: string;
  // The kind of picture (budget, progress label, planner): 'edit' types become 'photo' without a picture to change
  style: ImageStyle;
  description: string;
  examples: string[];
  // Every benchmark model, best first
  models: ImagePromptTypeModel[];
}

/** How many of a type's best models are its recommendations. */
export const RECOMMENDED_PER_TYPE = 5;
export const EDIT_FAMILY = 'Image Editing Outputs';

/**
 * A type's models, best first. Equal scores: the cheaper model first, then the faster one, so a
 * tie never costs the user more.
 */
export function rankModels(scores: number[]): ImagePromptTypeModel[] {
  if (scores.length !== BENCHMARK_COLUMNS.length) throw new Error(`expected ${BENCHMARK_COLUMNS.length} scores, got ${scores.length}`);
  const cost = (id: string) => IMAGE_MODEL_BY_ID.get(id)?.estCostUsd ?? Infinity;
  const seconds = (id: string) => IMAGE_MODEL_BY_ID.get(id)?.seconds ?? Infinity;
  const ranked = BENCHMARK_COLUMNS.map((c, i) => ({ id: c.modelId, score: scores[i] })).sort(
    (a, b) => b.score - a.score || cost(a.id) - cost(b.id) || seconds(a.id) - seconds(b.id),
  );
  const top = ranked.slice(0, RECOMMENDED_PER_TYPE);
  const total = top.reduce((sum, m) => sum + m.score, 0);
  const weights = top.map((m) => Math.round((m.score / total) * 100));
  // Rounding: the best model takes the difference, so the five add up to exactly 100
  weights[0] += 100 - weights.reduce((sum, w) => sum + w, 0);
  return ranked.map((m, i) => ({ ...m, weight: weights[i] ?? 0, recommended: i < RECOMMENDED_PER_TYPE }));
}

const T = (id: number, family: string, name: string, style: ImageStyle, description: string, examples: string[], scores: string): ImagePromptTypeSpec => ({
  id,
  family,
  name,
  style,
  description,
  examples,
  models: rankModels(scores.trim().split(/\s+/).map(Number)),
});

export const IMAGE_PROMPT_TYPES: ImagePromptTypeSpec[] = [

  // ---------- Marketing & Graphic Design ----------
  T(1, 'Marketing & Graphic Design', 'Banner', 'text', 'A wide promotional banner with a headline: sale, shop, website or event banners.', ['diwali sale ka banner bana do 50% off', 'create a website hero banner for my gym', 'shop opening banner with offer text'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(2, 'Marketing & Graphic Design', 'Poster', 'text', 'A poster with a title and details: events, movies, campaigns, concerts.', ['make a poster for our college fest', 'movie style poster with title "The Last Train"', 'ek motivational poster banao'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(3, 'Marketing & Graphic Design', 'Flyer', 'text', 'A single-page flyer for an event, offer or service with headline and details.', ['flyer for my yoga classes with timings and phone number', 'restaurant opening flyer banao', 'real estate flyer for a 2BHK flat'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(4, 'Marketing & Graphic Design', 'Pamphlet', 'text', 'A folded pamphlet or leaflet with sections of text and pictures.', ['pamphlet for a free health camp', 'school admission pamphlet bana do', 'leaflet design for a tuition centre'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 8.2 9.1 9.0 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(5, 'Marketing & Graphic Design', 'Brochure', 'text', 'A multi-panel company or product brochure with headings, text and photos.', ['tri-fold brochure for a travel agency', 'company brochure design for an IT firm', 'hotel brochure with rooms and prices'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 8.2 9.1 9.0 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(6, 'Marketing & Graphic Design', 'Social media post', 'text', 'A square social media post for Instagram, Facebook or LinkedIn, often with text.', ['instagram post for new year offer', 'linkedin post graphic about hiring', 'festival wishes post for my business page'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(7, 'Marketing & Graphic Design', 'Instagram story', 'text', 'A tall 9:16 Instagram or WhatsApp story / status graphic.', ['instagram story for flash sale', 'whatsapp status image for good morning', 'vertical story announcing a new product'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.2 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(8, 'Marketing & Graphic Design', 'Facebook cover', 'text', 'A wide cover or header image for a Facebook page, LinkedIn or Twitter profile.', ['facebook cover photo for my bakery', 'linkedin banner for a software engineer', 'twitter header with my channel name'], '9.6 9.3 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(9, 'Marketing & Graphic Design', 'YouTube thumbnail', 'text', 'A bold, eye-catching YouTube video thumbnail, usually with big text and a face or object.', ['youtube thumbnail for my video "Top 5 Phones under 20000"', 'cooking video ka thumbnail banao', 'gaming thumbnail with shocked face'], '9.6 9.2 8.9 8.8 7.8 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(10, 'Marketing & Graphic Design', 'Ad creative', 'text', 'An advertisement creative for social or display ads, with product and call to action.', ['facebook ad creative for my shoes brand', 'ad banner for an online course with "Enroll Now"', 'google display ad for a car service'], '9.6 9.2 8.9 8.6 7.6 8.7 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(11, 'Marketing & Graphic Design', 'Business card', 'text', 'A business or visiting card design with name, title and contact details.', ['visiting card for a lawyer named Rahul Sharma', 'modern business card design black and gold', 'mere naam ka business card bana do'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 9.0 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(12, 'Marketing & Graphic Design', 'Invitation card', 'text', 'An invitation card for a wedding, birthday, party or ceremony.', ['wedding invitation card in traditional style', 'birthday party invite for my son turning 5', 'griha pravesh invitation card banao'], '9.6 9.2 8.9 8.6 8.2 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(13, 'Marketing & Graphic Design', 'Menu', 'text', 'A restaurant or cafe menu card listing dishes and prices.', ['menu card for my cafe with coffee and sandwiches', 'restaurant menu design with prices in rupees', 'chai shop ka menu bana do'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 8.2 9.2 9.0 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(14, 'Marketing & Graphic Design', 'Certificate', 'text', 'A certificate of achievement, completion, appreciation or participation.', ['certificate of completion for a web development course', 'employee of the month certificate', 'participation certificate for a quiz competition'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 8.6 9.1 9.0 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(15, 'Marketing & Graphic Design', 'Letterhead', 'text', 'A company letterhead with logo, name and contact details at the top or bottom.', ['letterhead for my construction company', 'official letterhead design for a school', 'clinic letterhead with doctor name and address'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(16, 'Marketing & Graphic Design', 'Logo', 'logo', 'A logo for a brand, company, shop or channel.', ['logo for my cafe called Brew Haven', 'mere youtube channel ka logo banao', 'minimal logo for a tech startup'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(17, 'Marketing & Graphic Design', 'Infographic', 'text', 'An infographic that explains facts, steps or numbers visually with icons and text.', ['infographic about benefits of drinking water', 'steps to apply for a passport as an infographic', 'road safety tips infographic'], '9.4 9.4 8.4 7.9 5.8 7.9 8.4 8.3 9.0 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(18, 'Marketing & Graphic Design', 'Presentation slide', 'text', 'A presentation slide or deck page design with title and points.', ['title slide for my startup pitch deck', 'presentation slide about climate change', 'ppt slide design for quarterly sales'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 8.2 9.1 9.1 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(19, 'Marketing & Graphic Design', 'Book cover', 'text', 'A book cover with title and author name.', ['book cover for my thriller novel "Silent City"', 'children book cover with a fox', 'poetry book cover in minimal style'], '9.6 9.2 8.9 8.6 8.4 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(20, 'Marketing & Graphic Design', 'Magazine cover', 'text', 'A magazine cover with a person or theme, masthead and headlines.', ['fashion magazine cover with headlines', 'business magazine cover featuring a CEO', 'travel magazine cover about Ladakh'], '9.6 9.3 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(21, 'Marketing & Graphic Design', 'Packaging design', 'text', 'Packaging design for a box, pouch, bottle or can, with branding.', ['packaging design for my organic tea box', 'chips packet design', 'perfume bottle box packaging'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.9 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(22, 'Marketing & Graphic Design', 'Label', 'text', 'A product label for a jar, bottle or pack.', ['label for homemade pickle jar', 'wine bottle label design', 'honey jar label with brand name'], '9.6 9.2 8.9 8.6 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(23, 'Marketing & Graphic Design', 'Sticker', 'illustration', 'A die-cut sticker design, often with an outline and a cute or bold character.', ['cute cat sticker', 'laptop sticker saying "Code Life"', 'whatsapp sticker of a dancing panda'], '9.4 8.9 8.8 8.4 9.2 8.4 8.9 9.4 9.0 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(24, 'Marketing & Graphic Design', 'T-shirt print design', 'illustration', 'A graphic for printing on a t-shirt or hoodie.', ['t-shirt design for a gym with "No Pain No Gain"', 'tshirt print of a retro motorcycle', 'hoodie graphic for our college club'], '9.4 8.9 8.8 8.4 9.2 8.4 8.8 9.5 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),

  // ---------- Product & Commercial Photography ----------
  T(25, 'Product & Commercial Photography', 'Product photo', 'photo', 'A realistic photo of a product, for a shop, catalogue or website.', ['product photo of a leather wallet', 'realistic photo of my headphones on a desk', 'ecommerce product image of a watch'], '9.4 9.4 9.1 8.9 8.6 9.0 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(26, 'Product & Commercial Photography', 'White-background packshot', 'photo', 'A clean product packshot on a plain white background.', ['white background photo of a sneaker', 'packshot of a shampoo bottle', 'product on pure white background for website'], '9.4 9.4 9.1 8.9 8.6 9.0 8.0 8.4 8.9 8.7 8.7 8.4 8.3 8.5 7.5 6.5'),
  T(27, 'Product & Commercial Photography', 'Amazon-style listing image', 'photo', 'An Amazon / Flipkart style listing image of a product, sometimes with feature callouts.', ['amazon listing image for my water bottle', 'flipkart product images with features', 'main listing image for a mixer grinder'], '9.4 9.4 9.1 8.9 8.6 9.0 8.6 8.4 9.0 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(28, 'Product & Commercial Photography', 'Lifestyle product shot', 'photo', 'A product shown in real-life use or a styled lifestyle setting.', ['lifestyle shot of a coffee mug on a cozy table', 'person using my yoga mat in a sunny room', 'backpack in an outdoor travel scene'], '9.4 9.4 9.1 8.9 8.6 9.0 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(29, 'Product & Commercial Photography', 'Luxury product shot', 'photo', 'A premium, luxury product shot with dramatic lighting and rich materials.', ['luxury watch on black marble', 'premium perfume shot with gold reflections', 'high-end handbag photo'], '9.4 9.4 9.1 8.9 9.2 9.0 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(30, 'Product & Commercial Photography', 'Cosmetic / skincare shot', 'photo', 'A cosmetics, skincare or beauty product shot.', ['serum bottle with water splashes', 'skincare cream jar with flowers', 'lipstick product photo pink background'], '9.4 9.4 9.1 8.9 8.6 9.0 8.0 8.6 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(31, 'Product & Commercial Photography', 'Jewelry shot', 'photo', 'A close-up jewellery shot: rings, necklaces, earrings with sparkle and detail.', ['diamond ring close up', 'gold necklace photo on velvet', 'jhumka earrings product photo'], '9.4 9.4 9.1 8.9 8.9 9.2 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(32, 'Product & Commercial Photography', 'Food photography', 'photo', 'Appetising food photography of dishes, meals, snacks or desserts.', ['photo of butter chicken with naan', 'pizza top view food photography', 'chocolate cake slice close up'], '9.4 9.4 9.1 8.9 9.0 9.0 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(33, 'Product & Commercial Photography', 'Beverage ad', 'photo', 'A beverage or drink advertisement: cold drinks, coffee, juices, cocktails.', ['cold coffee ad with ice splash', 'mango juice bottle ad', 'cocktail glass with lime on a bar'], '9.4 9.4 9.1 8.9 8.6 9.0 8.6 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(34, 'Product & Commercial Photography', 'Product mockup', 'photo', 'A product mockup: a design placed on a real object such as a mug, box, phone or bag.', ['mockup of my design on a coffee cup', 'app screen mockup on a phone', 'tote bag mockup with my artwork'], '9.4 9.4 9.1 8.9 8.6 9.2 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(35, 'Product & Commercial Photography', 'Flat lay', 'photo', 'A flat lay: items neatly arranged and photographed from directly above.', ['flat lay of travel essentials', 'skincare products flat lay', 'stationery flat lay on pastel background'], '9.4 9.4 9.1 8.9 8.6 9.3 8.0 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(36, 'Product & Commercial Photography', 'Ghost mannequin image', 'photo', 'A ghost mannequin clothing photo: the garment looks worn but no person is visible.', ['ghost mannequin photo of my shirt', 'invisible mannequin image for a kurta', 'hollow man effect for a jacket'], '9.5 9.2 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 9.0 8.6 8.6 8.3 7.2 7.0'),

  // ---------- Fashion, People & Portraits ----------
  T(37, 'Fashion, People & Portraits', 'Model photoshoot', 'photo', 'A fashion model photoshoot: a person modelling clothes or accessories.', ['female model wearing a red saree in a studio', 'male model photoshoot in a denim jacket', 'fashion shoot on a city street'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(38, 'Fashion, People & Portraits', 'Fashion catalogue image', 'photo', 'A fashion catalogue image showing a garment on a model, consistent and clean.', ['catalogue photo of a kurti on a model', 'clothing catalogue images for my store', 'model wearing my t-shirt, front view'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.6 8.6 8.0 8.3 8.5 9.0 7.6 6.4'),
  T(39, 'Fashion, People & Portraits', 'Virtual try-on', 'photo', 'Virtual try-on: show a person wearing a given garment or accessory.', ['show me wearing this jacket', 'try this dress on the model', 'put these glasses on my photo'], '9.5 9.3 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 8.9 8.6 8.6 8.9 7.2 7.0'),
  T(40, 'Fashion, People & Portraits', 'Lookbook', 'photo', 'A fashion lookbook page: styled outfits for a collection or season.', ['summer lookbook for my clothing brand', 'winter collection lookbook photos', 'ethnic wear lookbook'], '9.4 9.5 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(41, 'Fashion, People & Portraits', 'Portrait', 'photo', 'A realistic portrait of a person.', ['portrait of an old man with a white beard', 'realistic portrait of a young Indian woman', 'close up portrait in window light'], '9.4 9.4 9.1 9.1 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(42, 'Fashion, People & Portraits', 'Professional headshot', 'photo', 'A professional headshot for LinkedIn, a resume or a company profile.', ['linkedin headshot in a suit', 'corporate headshot with grey background', 'professional photo for my resume'], '9.4 9.5 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(43, 'Fashion, People & Portraits', 'Passport-style photo', 'photo', 'A passport, visa or ID style photo: plain background, front-facing.', ['passport size photo with white background', 'visa photo format', 'id card photo'], '8.0 7.7 7.9 7.4 6.3 7.5 7.3 6.7 7.4 7.5 7.4 7.1 7.1 6.8 5.7 5.5'),
  T(44, 'Fashion, People & Portraits', 'Avatar', 'illustration', 'An avatar or stylised profile character.', ['cartoon avatar of me', 'gaming avatar of a ninja', '3d avatar for my profile'], '9.4 8.9 8.8 8.4 9.4 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(45, 'Fashion, People & Portraits', 'Profile picture', 'photo', 'A profile picture or DP for social media.', ['whatsapp dp of a boy with sunglasses', 'instagram profile picture aesthetic', 'profile pic for my business account'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(46, 'Fashion, People & Portraits', 'Group or event photo', 'photo', 'A group or event photo: several people together at a party, office or wedding.', ['group photo of friends at a beach party', 'office team photo', 'family photo at a wedding'], '9.4 9.4 9.1 9.0 8.4 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(47, 'Fashion, People & Portraits', 'Kids / baby portrait', 'photo', 'A portrait of a baby or child.', ['cute baby photoshoot with balloons', 'newborn baby sleeping in a basket', 'kid portrait in a garden'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(48, 'Fashion, People & Portraits', 'Pose reference', 'photo', 'A pose reference: a person in a specific pose for artists or photographers.', ['pose reference of a man running', 'sitting pose reference for drawing', 'dance pose reference'], '9.4 9.4 9.1 9.0 8.5 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 7.4'),
  T(49, 'Fashion, People & Portraits', 'Multi-angle character sheet', 'illustration', 'A multi-angle character sheet: the same character from front, side and back.', ['character sheet front side back view', 'turnaround of my game hero', 'same character from multiple angles'], '9.3 9.4 8.8 8.6 8.6 8.9 8.4 7.8 9.0 8.8 7.8 8.5 8.4 9.0 7.6 7.4'),

  // ---------- 2D Art & Illustration ----------
  T(50, '2D Art & Illustration', 'Cartoon', 'illustration', 'A cartoon-style drawing.', ['cartoon of a lion wearing glasses', 'funny cartoon of a teacher', 'ek cartoon bana do monkey ka'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(51, '2D Art & Illustration', 'Comic panel', 'illustration', 'A comic strip or comic panel with scenes and speech bubbles.', ['comic strip about office life', '4 panel comic of a cat and dog', 'superhero comic panel'], '9.5 8.9 8.8 8.4 8.8 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(52, '2D Art & Illustration', 'Manga page', 'illustration', 'A manga page in black-and-white Japanese comic style.', ['manga page of a samurai fight', 'black and white manga panels', 'shonen manga scene'], '9.4 8.8 8.6 8.6 9.0 8.2 8.0 8.1 8.7 8.4 7.0 8.5 8.0 8.4 7.5 7.6'),
  T(53, '2D Art & Illustration', 'Anime art', 'illustration', 'Anime-style art.', ['anime girl in the rain', 'anime boy with a sword', 'mujhe anime style mein bana do'], '9.2 8.8 8.6 8.6 9.6 8.2 8.0 8.1 8.7 8.4 7.0 8.5 8.0 8.4 7.5 7.6'),
  T(54, '2D Art & Illustration', 'Disney-style 2D', 'illustration', 'Classic Disney-like 2D animated style.', ['disney style princess', '2d animated movie style forest', 'classic cartoon movie style character'], '9.4 8.9 8.8 8.4 9.4 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(55, '2D Art & Illustration', 'Children\'s book illustration', 'illustration', 'An illustration for a children\'s storybook: soft, friendly and colourful.', ['storybook illustration of a rabbit in a forest', 'kids book page with a little girl and a kite', 'bedtime story illustration'], '9.4 8.9 8.8 8.4 9.4 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(56, '2D Art & Illustration', 'Vector illustration', 'illustration', 'A vector illustration with clean shapes, scalable and flat.', ['vector illustration of a city skyline', 'vector art of a delivery boy', 'svg style illustration'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.6 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(57, '2D Art & Illustration', 'Flat illustration', 'illustration', 'A flat-design illustration: simple shapes, no shading, modern colours.', ['flat illustration of people working on laptops', 'flat design illustration for my website hero', 'minimal flat illustration of a doctor'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.5 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(58, '2D Art & Illustration', 'Icon set', 'logo', 'A set of matching icons in one style.', ['icon set for a food delivery app', '10 icons for my website services', 'line icons set for settings, profile, home'], '9.1 8.6 8.2 7.9 7.8 8.0 9.1 9.7 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(59, '2D Art & Illustration', 'Mascot', 'illustration', 'A brand or team mascot character.', ['mascot for my pizza brand', 'cricket team mascot tiger', 'cute mascot for an app'], '9.4 8.9 8.8 8.4 9.3 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(60, '2D Art & Illustration', 'Character design', 'illustration', 'An original character design for a story, game or brand.', ['design a fantasy warrior character', 'character design of a robot girl', 'villain character concept'], '9.4 8.9 8.8 8.4 9.4 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(61, '2D Art & Illustration', 'Chibi', 'illustration', 'Chibi style: tiny, cute characters with big heads.', ['chibi version of a couple', 'chibi anime cat girl', 'cute chibi soldier'], '9.2 8.8 8.6 8.6 9.6 8.2 8.0 8.1 8.7 8.4 7.0 8.5 8.0 8.4 7.5 7.6'),
  T(62, '2D Art & Illustration', 'Caricature', 'illustration', 'A caricature with exaggerated features.', ['caricature of a man with big ears', 'funny caricature of a cricket fan', 'exaggerated cartoon caricature'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(63, '2D Art & Illustration', 'Emoji / sticker', 'illustration', 'An emoji or small chat sticker.', ['custom emoji of a laughing potato', 'emoji set for my brand', 'sticker of a thumbs up cat'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.5 8.9 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(64, '2D Art & Illustration', 'Pixel art', 'illustration', 'Pixel art in retro 8-bit or 16-bit game style.', ['pixel art of a castle', '8 bit character of a knight', 'retro pixel art sunset'], '9.4 8.9 8.8 8.4 9.0 8.4 8.5 8.9 8.5 8.6 8.3 8.2 8.1 8.0 7.5 7.8'),
  T(65, '2D Art & Illustration', 'Line art / coloring page', 'illustration', 'Line art or a colouring page with clean black outlines and no colour.', ['colouring page of an elephant for kids', 'line art of a mandala', 'outline drawing to colour'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.6 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),

  // ---------- 3D Graphics ----------
  T(66, '3D Graphics', '3D cartoon character', 'illustration', 'A 3D cartoon character.', ['3d cartoon boy with a backpack', '3d cute dragon character', '3d animated character of a chef'], '9.4 9.0 9.0 8.7 9.1 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(67, '3D Graphics', 'Pixar-style 3D', 'illustration', 'A Pixar-like 3D animated movie look.', ['pixar style family in a kitchen', 'pixar style version of a dog', '3d animated movie style scene'], '9.4 9.0 9.0 8.7 9.3 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(68, '3D Graphics', '3D product render', 'photo', 'A 3D render of a product, clean and realistic.', ['3d render of a smartwatch', 'product render of a bottle in studio light', 'c4d style render of headphones'], '9.4 9.2 9.0 8.7 9.1 9.1 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(69, '3D Graphics', '3D icon', 'illustration', 'A glossy 3D icon.', ['3d icon of a rocket', '3d app icon for wallet', 'glossy 3d heart icon'], '9.4 9.0 9.0 8.7 9.1 8.7 8.1 8.9 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(70, '3D Graphics', 'Isometric scene', 'illustration', 'An isometric scene or diorama.', ['isometric office room', 'isometric city block', 'isometric game map'], '9.4 9.0 9.0 8.7 9.1 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(71, '3D Graphics', 'Clay / plasticine style', 'illustration', 'Clay or plasticine stop-motion style.', ['claymation style cat', 'plasticine figure of a farmer', 'clay style cute house'], '9.4 9.0 9.0 8.7 9.4 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(72, '3D Graphics', 'Low-poly', 'illustration', 'Low-poly 3D style with visible flat polygons.', ['low poly mountain landscape', 'low poly fox', 'low poly island game art'], '9.4 9.0 9.0 8.7 9.1 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(73, '3D Graphics', 'Voxel art', 'illustration', 'Voxel art made of small cubes, Minecraft-like.', ['voxel art of a house', 'voxel character', 'cube style voxel island'], '9.4 9.0 9.0 8.7 9.1 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(74, '3D Graphics', '3D environment', 'illustration', 'A 3D environment or world scene.', ['3d fantasy forest environment', '3d sci-fi corridor', '3d render of a cosy cabin interior'], '9.4 9.0 9.0 8.7 9.4 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(75, '3D Graphics', 'Architectural 3D visualization', 'photo', 'An architectural 3D visualisation of a building or space.', ['3d visualization of a modern villa', 'architectural render of an office building', 'archviz of a house at dusk'], '9.4 9.2 8.9 8.6 9.0 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(76, '3D Graphics', 'Realistic 3D object', 'photo', 'A realistic 3D model of an object.', ['realistic 3d chair model', '3d render of a sports car', 'photoreal 3d sneaker'], '9.4 9.0 9.0 8.7 9.1 9.0 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(77, '3D Graphics', 'Game asset', 'illustration', 'A game asset: item, prop, weapon or character for a video game.', ['game asset sword', 'potion bottle game item', 'treasure chest asset for my mobile game'], '9.4 9.0 9.0 8.7 9.1 8.7 8.3 8.6 8.9 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),

  // ---------- Realistic Images ----------
  T(78, 'Realistic Images', 'Photorealistic human', 'photo', 'A photorealistic picture of a person.', ['realistic photo of a girl at a cafe', 'photorealistic indian man in a kurta', 'real looking photo of a farmer in a field'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.0 8.3 8.5 8.7 7.6 6.4'),
  T(79, 'Realistic Images', 'Cinematic still', 'photo', 'A cinematic movie still with dramatic lighting and composition.', ['cinematic shot of a man in the rain at night', 'movie scene of a car chase', 'film still with moody colours'], '9.4 9.3 9.1 8.9 9.3 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(80, 'Realistic Images', 'Landscape', 'photo', 'A landscape or nature scene.', ['mountain landscape at sunrise', 'kerala backwaters scenery', 'beautiful nature scene with a lake'], '9.4 9.2 9.1 8.9 9.3 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(81, 'Realistic Images', 'Wildlife', 'photo', 'Wildlife and animal photography.', ['tiger in the jungle', 'eagle flying over mountains', 'elephant family at a waterhole'], '9.4 9.3 9.1 8.9 9.3 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(82, 'Realistic Images', 'Street photography', 'photo', 'Street photography of everyday city life.', ['old delhi street photo', 'street vendor in mumbai rain', 'busy market candid photo'], '9.4 9.2 9.1 8.9 9.3 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.8 8.6 7.6 6.6'),
  T(83, 'Realistic Images', 'Aerial / drone view', 'photo', 'An aerial or drone view from above.', ['drone shot of a city at night', 'aerial view of a beach', 'top view of farmland'], '9.4 9.2 9.1 8.9 9.3 9.0 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(84, 'Realistic Images', 'Macro close-up', 'photo', 'A macro close-up showing tiny details.', ['macro shot of a dew drop on a leaf', 'close up of a bee on a flower', 'macro of an eye'], '9.4 9.2 9.1 8.9 9.3 9.2 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(85, 'Realistic Images', 'Night / astro photo', 'photo', 'A night or astrophotography shot: stars, milky way, city lights.', ['milky way over mountains', 'night sky full of stars', 'city skyline at night with long exposure'], '9.4 9.2 9.1 8.9 9.4 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(86, 'Realistic Images', 'Underwater scene', 'photo', 'An underwater scene.', ['underwater coral reef with fish', 'scuba diver near a shipwreck', 'turtle swimming underwater'], '9.4 9.2 9.1 8.9 9.3 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(87, 'Realistic Images', 'Vintage / historical-style photo', 'photo', 'A vintage or historical-style photo: old film, sepia, a past era.', ['1950s style photo of a street', 'sepia photo of an old village', 'vintage polaroid of a couple'], '9.4 9.3 9.1 8.9 9.5 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(88, 'Realistic Images', 'Stock photo', 'photo', 'A generic stock photo for websites, blogs or ads.', ['stock photo of people in a meeting', 'stock image of a doctor with a patient', 'student studying stock photo'], '9.4 9.4 9.1 9.0 8.8 8.8 7.8 8.0 8.2 8.6 8.6 8.3 8.5 8.7 7.6 6.4'),

  // ---------- Architecture & Spatial Design ----------
  T(89, 'Architecture & Spatial Design', 'Interior design', 'photo', 'Interior design of a room.', ['modern living room interior', 'bedroom interior design in scandinavian style', 'kitchen design idea'], '9.4 9.2 8.9 8.6 9.0 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(90, 'Architecture & Spatial Design', 'Virtual staging', 'photo', 'Virtual staging: furnishing an empty room photo.', ['add furniture to this empty room', 'stage this vacant apartment', 'empty flat ko furnished dikhao'], '9.4 9.4 9.1 8.6 9.0 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(91, 'Architecture & Spatial Design', 'Exterior / facade', 'photo', 'A building exterior or facade design.', ['modern house front elevation', 'facade design for a shop', 'exterior of a 3 storey building'], '9.4 9.2 8.9 8.6 9.2 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(92, 'Architecture & Spatial Design', 'Landscape / garden design', 'photo', 'Landscape or garden design.', ['backyard garden design', 'terrace garden idea', 'landscaping around a villa'], '9.4 9.2 8.9 8.6 9.2 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(93, 'Architecture & Spatial Design', 'Floor plan visualization', 'text', 'A floor plan or its 3D visualisation, with rooms, walls and labels.', ['2bhk floor plan', '3d floor plan from this layout', 'house plan with room sizes'], '8.9 8.8 7.9 7.4 5.3 7.4 7.9 7.8 8.4 8.3 6.3 8.3 7.0 6.3 5.5 4.3'),
  T(94, 'Architecture & Spatial Design', 'Site plan / map', 'text', 'A site plan or map of a plot, campus or area.', ['site plan of a residential plot', 'campus map illustration', 'layout map of a township'], '9.4 9.4 8.4 7.9 5.8 7.9 8.4 8.3 8.9 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(95, 'Architecture & Spatial Design', 'Urban planning visual', 'photo', 'An urban planning or city development visual.', ['smart city concept visual', 'urban plan of a new town square', 'future city development render'], '9.4 9.2 8.9 8.6 9.0 8.9 7.9 8.2 8.5 8.8 8.3 8.3 8.1 8.2 7.4 6.6'),
  T(96, 'Architecture & Spatial Design', 'Sketch-to-render', 'photo', 'Turning an architectural sketch or drawing into a realistic render.', ['turn my sketch into a realistic building', 'render this house drawing', 'naksha ko real bana do'], '9.5 9.2 9.4 8.9 7.8 9.1 8.8 8.2 8.9 9.0 8.9 8.6 8.6 8.3 7.2 7.0'),
  T(97, 'Architecture & Spatial Design', 'Furniture design', 'photo', 'Furniture design.', ['modern wooden chair design', 'sofa design concept', 'study table design'], '9.4 9.0 9.0 8.7 9.1 9.0 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(98, 'Architecture & Spatial Design', 'Car / industrial design concept', 'illustration', 'A car or industrial product design concept.', ['futuristic electric car concept', 'industrial design of a drone', 'concept bike design'], '9.4 9.0 9.0 8.7 9.3 8.7 8.1 8.6 8.5 8.6 8.2 8.3 8.3 8.3 7.5 6.6'),
  T(99, 'Architecture & Spatial Design', 'Room makeover', 'photo', 'A room makeover: the same room redesigned or redecorated.', ['makeover of my bedroom', 'redesign this living room in boho style', 'is room ko modern bana do'], '9.5 9.4 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 8.9 8.6 8.6 8.3 7.2 7.0'),

  // ---------- Art Styles ----------
  T(100, 'Art Styles', 'Oil painting', 'illustration', 'An oil painting.', ['oil painting of a village', 'oil painting style portrait', 'oil painting of a starry night sky'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(101, 'Art Styles', 'Watercolor', 'illustration', 'A watercolour painting.', ['watercolor painting of a red panda', 'watercolour flowers', 'watercolor landscape of a lake'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(102, 'Art Styles', 'Pencil sketch', 'illustration', 'A pencil sketch or drawing.', ['pencil sketch of a girl', 'graphite drawing of an old house', 'sketch of my dog'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.8 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(103, 'Art Styles', 'Charcoal', 'illustration', 'A charcoal drawing.', ['charcoal portrait of a man', 'charcoal sketch of a horse', 'dark charcoal city drawing'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(104, 'Art Styles', 'Digital painting', 'illustration', 'A digital painting.', ['digital painting of a warrior', 'digital art of a sunset city', 'painterly digital portrait'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(105, 'Art Styles', 'Concept art', 'illustration', 'Concept art for a film, game or story.', ['concept art of an alien planet', 'game concept art of a castle', 'environment concept art'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(106, 'Art Styles', 'Surreal art', 'illustration', 'Surreal, dreamlike art.', ['surreal art of a whale flying in the sky', 'dreamlike melting clocks', 'surreal floating islands'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(107, 'Art Styles', 'Abstract art', 'illustration', 'Abstract art: shapes, colours and textures.', ['abstract art for my wall', 'colourful abstract painting', 'abstract geometric art'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(108, 'Art Styles', 'Pop art', 'illustration', 'Pop art in a bold comic-print style.', ['pop art portrait', 'pop art of a soda bottle', 'pop art comic woman'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 9.0 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(109, 'Art Styles', 'Ink / calligraphy', 'text', 'Ink drawing or calligraphy, including lettering in English, Hindi or other scripts.', ['calligraphy of my name', 'hindi calligraphy "shubh vivah"', 'ink brush art of bamboo'], '9.3 9.2 8.9 8.6 8.4 8.5 9.0 8.6 9.1 9.1 7.8 9.3 8.2 7.8 7.0 5.8'),
  T(110, 'Art Styles', 'Stained glass', 'illustration', 'Stained glass style art.', ['stained glass window of a peacock', 'stained glass style rose', 'church window art'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),

  // ---------- Technical & Informational Visuals ----------
  T(111, 'Technical & Informational Visuals', 'Diagram', 'text', 'A diagram showing parts, systems or relationships with labels.', ['diagram of the water cycle', 'system architecture diagram', 'labelled diagram of a plant cell'], '9.4 9.3 8.4 7.9 5.8 7.9 8.4 8.3 8.9 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(112, 'Technical & Informational Visuals', 'Flowchart', 'text', 'A flowchart of steps and decisions.', ['flowchart for login process', 'flowchart of an order system', 'process flow diagram'], '9.4 9.3 8.4 7.9 5.8 7.9 8.4 8.3 8.9 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(113, 'Technical & Informational Visuals', 'Chart / graph', 'text', 'A chart or graph picture of data: bars, lines, pies.', ['bar chart of sales by month', 'pie chart of expenses', 'line graph showing growth'], '7.9 7.8 6.9 6.4 4.3 6.4 6.9 6.8 7.4 7.3 5.3 7.3 6.0 5.3 4.5 3.3'),
  T(114, 'Technical & Informational Visuals', 'Mind map', 'text', 'A mind map with a central idea and branches.', ['mind map of photosynthesis', 'mind map for my business plan', 'study mind map for history chapter'], '9.4 9.3 8.4 7.9 5.8 7.9 8.4 8.3 8.9 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(115, 'Technical & Informational Visuals', 'Scientific illustration', 'illustration', 'A scientific illustration.', ['illustration of the solar system', 'DNA structure illustration', 'scientific drawing of a volcano cross section'], '9.3 9.3 8.5 8.0 7.6 8.0 7.8 8.4 8.5 8.4 7.4 8.4 7.6 7.2 6.6 5.6'),
  T(116, 'Technical & Informational Visuals', 'Medical / anatomy illustration', 'illustration', 'A medical or anatomy illustration.', ['human heart anatomy illustration', 'labelled skeleton', 'medical illustration of the brain'], '9.4 9.3 8.5 8.0 7.6 8.0 7.8 8.4 8.5 8.4 7.4 8.4 7.6 7.2 6.6 5.6'),
  T(117, 'Technical & Informational Visuals', 'Map', 'text', 'A map: city, country, route, fantasy or tourist map.', ['map of india with states', 'fantasy world map', 'tourist map of goa'], '9.4 9.4 8.4 7.9 5.8 7.9 8.4 8.3 8.9 8.8 6.8 8.8 7.5 6.8 6.0 4.8'),
  T(118, 'Technical & Informational Visuals', 'Blueprint', 'text', 'A blueprint or technical drawing.', ['blueprint of a house', 'technical blueprint of a robot', 'engineering drawing of a gear'], '8.9 8.8 7.9 7.4 5.3 7.4 7.9 7.8 8.4 8.3 6.3 8.3 7.0 6.3 5.5 4.3'),
  T(119, 'Technical & Informational Visuals', 'App / UI mockup', 'text', 'A mobile app or UI screen mockup image.', ['app ui mockup image for a food delivery app', 'mobile login screen design image', 'dashboard ui design picture'], '9.5 9.2 8.5 8.1 6.8 8.2 8.6 8.5 8.7 9.4 7.0 8.6 7.6 7.0 6.4 5.0'),
  T(120, 'Technical & Informational Visuals', 'Website mockup', 'text', 'A website page mockup image.', ['website mockup image for a bakery', 'landing page design mockup picture', 'homepage design image'], '9.5 9.2 8.5 8.1 6.8 8.2 8.6 8.5 8.7 9.4 7.0 8.6 7.6 7.0 6.4 5.0'),
  T(121, 'Technical & Informational Visuals', 'Storyboard', 'illustration', 'A storyboard: a sequence of frames showing scenes.', ['storyboard for an ad in 6 frames', 'comic style storyboard of a short film', 'scene by scene storyboard'], '9.3 9.4 8.8 8.6 8.6 8.9 8.4 7.8 9.0 8.8 7.8 8.5 8.4 9.0 7.6 7.4'),

  // ---------- Image Editing Outputs ----------
  T(122, 'Image Editing Outputs', 'Upscaled image', 'edit', 'Upscaling: making a picture sharper and larger.', ['upscale this photo', 'make this image HD', 'is photo ki quality badha do'], '8.8 9.0 8.7 8.3 7.4 8.6 7.6 8.0 8.5 8.4 8.5 8.2 8.0 7.8 7.4 7.4'),
  T(123, 'Image Editing Outputs', 'Background removed', 'edit', 'Removing the background from a picture.', ['remove the background', 'background hata do', 'make the background transparent'], '8.8 8.5 8.4 7.8 6.5 8.4 9.0 9.0 9.2 8.2 9.1 8.2 7.6 7.2 7.6 7.0'),
  T(124, 'Image Editing Outputs', 'Background replaced', 'edit', 'Replacing the background of a picture.', ['change the background to a beach', 'background white kar do', 'put me in front of the Eiffel tower'], '9.5 9.2 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 9.1 8.6 8.6 8.3 7.2 7.0'),
  T(125, 'Image Editing Outputs', 'Object added / removed', 'edit', 'Adding or removing objects in a picture.', ['remove the person behind me', 'add a hat on him', 'is photo se wire hata do'], '9.5 9.2 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 9.2 8.6 8.6 8.3 7.2 7.0'),
  T(126, 'Image Editing Outputs', 'Clothing changed', 'edit', 'Changing a person\'s clothes in a picture.', ['change my shirt to a suit', 'make her wear a red saree', 'kapde badal do'], '9.5 9.2 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 8.9 8.6 8.6 8.8 7.2 7.0'),
  T(127, 'Image Editing Outputs', 'Consistent character / face', 'edit', 'Keeping the same character or face across new pictures.', ['same girl in a different place', 'keep my face and make me an astronaut', 'use this character in a new scene'], '9.3 9.4 8.8 8.6 8.6 8.9 8.4 7.8 9.0 8.8 7.8 8.5 8.4 9.0 7.6 7.4'),
  T(128, 'Image Editing Outputs', 'Restored old photo', 'edit', 'Restoring an old, damaged photo.', ['restore this old photo', 'fix scratches in my grandfather photo', 'purani photo theek kar do'], '8.8 9.0 8.7 8.3 7.4 8.6 7.6 8.0 8.5 8.4 8.5 8.2 8.0 7.8 7.4 7.4'),
  T(129, 'Image Editing Outputs', 'Colorized black-and-white photo', 'edit', 'Colourising a black-and-white photo.', ['colorize this black and white photo', 'old photo mein colour bhar do', 'make this photo coloured'], '8.8 9.0 8.7 8.3 7.4 8.6 7.6 8.0 8.5 8.4 8.5 8.2 8.0 7.8 7.4 7.4'),
  T(130, 'Image Editing Outputs', 'Style transfer', 'edit', 'Changing the style of a picture: anime, Ghibli, painting, cartoon.', ['make this photo ghibli style', 'turn me into anime', 'is photo ko cartoon bana do'], '9.4 9.2 8.9 8.6 9.3 8.9 8.5 8.6 8.8 9.0 8.4 8.4 8.3 8.4 7.6 7.8'),
  T(131, 'Image Editing Outputs', 'Sketch to realistic', 'edit', 'Turning a sketch into a realistic picture.', ['make this sketch realistic', 'turn this drawing into a photo', 'meri drawing ko real bana do'], '9.4 9.2 8.9 8.6 9.3 9.1 8.5 8.6 8.8 9.0 8.4 8.4 8.3 8.4 7.6 7.8'),
  T(132, 'Image Editing Outputs', '2D to 3D style', 'edit', 'Turning a 2D picture into a 3D style.', ['make this logo 3d', 'convert my drawing to 3d', '3d version of this character'], '9.4 9.2 8.9 8.6 9.3 8.9 8.5 8.6 8.8 9.0 8.4 8.4 8.3 8.4 7.6 7.8'),
  T(133, 'Image Editing Outputs', 'Relighting / color correction', 'edit', 'Relighting or colour correcting a picture.', ['make it brighter', 'fix the lighting in this photo', 'warm colour grade kar do'], '9.5 9.2 9.4 8.9 7.8 9.0 8.8 8.2 8.9 9.0 9.0 8.6 8.6 8.3 7.2 7.0'),
  T(134, 'Image Editing Outputs', 'Outpainting (extending an image)', 'edit', 'Outpainting: extending a picture beyond its edges.', ['extend this image to 16:9', 'make the photo wider', 'expand the background on both sides'], '9.0 9.1 8.9 8.4 8.6 9.0 8.5 8.1 8.6 8.6 9.3 8.3 8.2 8.0 7.5 7.4'),
  T(135, 'Image Editing Outputs', 'In-image text replaced', 'edit', 'Replacing text written inside a picture.', ['change the text on this poster to "Grand Sale"', 'replace the name on the banner', 'is image ka text badal do'], '9.5 9.2 9.2 8.9 7.8 9.0 9.4 8.2 8.9 9.2 8.9 8.6 8.6 8.3 7.2 7.0'),

  // ---------- Entertainment & Lifestyle ----------
  T(136, 'Entertainment & Lifestyle', 'Game character', 'illustration', 'A video game character.', ['game character of a cyberpunk hacker', 'rpg mage character', 'mobile game hero'], '9.4 8.9 8.8 8.4 9.4 8.4 8.5 9.1 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(137, 'Entertainment & Lifestyle', 'Game environment', 'illustration', 'A video game environment or level.', ['game level in a jungle temple', 'open world landscape for a game', 'sci-fi game environment'], '9.4 9.2 9.1 8.9 9.5 8.9 7.8 8.0 8.4 8.7 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(138, 'Entertainment & Lifestyle', 'Fantasy / sci-fi art', 'illustration', 'Fantasy or science-fiction art.', ['dragon over a castle', 'spaceship battle in space', 'fantasy elf queen'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(139, 'Entertainment & Lifestyle', 'Tattoo design', 'illustration', 'A tattoo design.', ['tattoo of a lion with a crown', 'minimal tattoo of a wave', 'mom dad tattoo design'], '9.4 8.9 8.8 8.4 9.2 8.4 8.5 9.4 8.5 8.6 8.3 8.2 8.1 8.0 7.5 6.8'),
  T(140, 'Entertainment & Lifestyle', 'Wallpaper', 'illustration', 'A desktop or phone wallpaper.', ['phone wallpaper of a calm lake', 'laptop wallpaper minimal dark', 'aesthetic mobile wallpaper'], '9.4 9.2 9.1 8.9 9.3 8.9 7.8 8.0 8.4 9.0 8.2 8.3 8.4 8.6 7.6 6.6'),
  T(141, 'Entertainment & Lifestyle', 'Meme', 'text', 'A meme picture with a funny caption.', ['meme about mondays', 'funny meme of a cat with caption', 'engineer life meme'], '9.6 9.2 8.9 8.9 7.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(142, 'Entertainment & Lifestyle', 'Trading card', 'text', 'A trading card or collectible card with art and stats.', ['trading card of my dog with stats', 'cricket player card with stats', 'fantasy creature card'], '9.6 9.2 8.9 8.6 8.6 8.5 9.3 8.6 9.0 9.1 7.8 8.9 8.2 7.8 7.0 5.8'),
  T(143, 'Entertainment & Lifestyle', 'Album cover', 'illustration', 'An album or music cover art.', ['album cover for my lofi song', 'rap album cover dark style', 'spotify playlist cover'], '9.4 8.8 8.8 8.4 9.6 8.5 8.7 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),
  T(144, 'Entertainment & Lifestyle', 'Tarot / oracle card', 'illustration', 'A tarot or oracle card.', ['tarot card of the moon', 'oracle card with a goddess', 'tarot deck card design'], '9.2 8.8 8.8 8.4 9.6 8.5 8.1 8.6 8.3 8.6 8.4 8.1 8.2 8.1 7.8 7.0'),

  // ---------- Logo Design ----------
  T(145, 'Logo Design', 'Wordmark logo', 'logo', 'A wordmark logo: the brand name in distinctive lettering.', ['wordmark logo for "Zentro"', 'text only logo for my bakery', 'typography logo of my name'], '9.0 8.6 8.2 7.9 7.8 8.0 9.3 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(146, 'Logo Design', 'Lettermark / monogram', 'logo', 'A lettermark or monogram logo from initials.', ['monogram logo with letters AK', 'lettermark logo for RS Enterprises', 'initials logo'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(147, 'Logo Design', 'Pictorial / icon logo', 'logo', 'A pictorial or icon logo: a symbol without text.', ['icon logo of a leaf', 'symbol logo for a fitness app', 'logo mark of a bird'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(148, 'Logo Design', 'Abstract logo', 'logo', 'An abstract logo of shapes.', ['abstract logo for a consulting firm', 'geometric abstract logo', 'abstract swirl logo'], '9.0 8.6 8.2 7.9 8.4 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(149, 'Logo Design', 'Mascot logo', 'logo', 'A mascot logo with a character.', ['mascot logo of a tiger for an esports team', 'chef mascot logo', 'cartoon owl logo for a school'], '9.0 8.6 8.2 7.9 8.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(150, 'Logo Design', 'Emblem / badge logo', 'logo', 'An emblem or badge logo: the name inside a shape.', ['badge logo for a coffee roastery', 'emblem logo for a football club', 'vintage badge for a barber shop'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(151, 'Logo Design', 'Combination mark (icon + text)', 'logo', 'A combination mark: an icon together with the brand name.', ['logo with icon and name for "GreenLeaf"', 'logo of a house with text "Dream Homes"', 'icon plus text logo'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(152, 'Logo Design', 'Vintage / retro logo', 'logo', 'A vintage or retro style logo.', ['retro 70s logo for a diner', 'vintage logo for a whisky brand', 'old school logo'], '9.0 8.6 8.2 7.9 8.5 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(153, 'Logo Design', '3D / gradient logo', 'logo', 'A 3D or gradient logo.', ['3d logo for my gaming channel', 'gradient logo for a fintech app', 'glossy 3d logo'], '9.3 9.0 8.2 7.9 8.6 8.0 9.1 9.0 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(154, 'Logo Design', 'Hand-drawn / signature logo', 'logo', 'A hand-drawn or signature-style logo.', ['signature logo of my name for photography', 'hand drawn logo for a bakery', 'script signature logo'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.5 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
  T(155, 'Logo Design', 'Negative-space logo', 'logo', 'A negative-space logo with a hidden shape.', ['negative space logo of a fox and a tree', 'hidden arrow logo', 'clever negative space logo'], '8.5 8.1 7.7 7.4 7.3 7.5 8.6 9.0 7.8 8.0 7.5 7.6 7.1 6.7 6.5 5.3'),
  T(156, 'Logo Design', 'Logo mockup (signage, cards, apparel)', 'photo', 'A logo shown on real objects: signboards, cards, apparel.', ['show my logo on a shop signboard', 'logo mockup on a t-shirt and business card', 'logo on an office wall'], '9.5 9.4 9.1 8.9 8.6 9.0 8.4 8.4 8.6 8.7 8.4 8.4 8.3 8.5 7.5 6.5'),
  T(157, 'Logo Design', 'Brand identity sheet / logo variations', 'logo', 'A brand identity sheet: logo variations, colours and fonts.', ['brand identity sheet for my startup', 'logo variations and colour palette', 'brand guideline board'], '9.5 9.3 8.7 8.3 6.5 8.2 9.0 9.0 9.1 9.0 7.2 9.1 7.9 7.3 6.5 5.2'),
  T(158, 'Logo Design', 'Favicon / app icon', 'logo', 'A favicon or app icon.', ['app icon for a notes app', 'favicon for my website', 'play store icon for my game'], '9.0 8.6 8.2 7.9 7.8 8.0 9.1 9.7 8.3 8.5 8.0 8.1 7.6 7.2 7.0 5.8'),
];

/** What is embedded for a type: its family too, as names like "Landscape" or "Portrait" mean little alone. */
export function imagePromptTypeText(t: Pick<ImagePromptTypeSpec, 'family' | 'name' | 'description' | 'examples'>): string {
  return `${t.family}: ${t.name}. ${t.description}\nExamples:\n${t.examples.map((e) => `- ${e}`).join('\n')}`;
}
