/**
 * Video edit types: the kinds of change people ask for in a clip Leo already made, and the way each
 * one is done. Before this every change went to the edit model, whatever it was: words on screen came
 * out misspelt ("AK Khushboo" as "AKKhubu", Dec 2026), "remove the sound" was paid for, and a face
 * from the user's photo could not be put into the clip at all (the photo became the first frame).
 *
 * The same design as the video prompt types (video-prompt-type-catalog.ts): this file is the source of
 * the `video_edit_types` and `video_edit_type_models` tables. On startup VideoPromptTypeService writes
 * changed entries to the database and embeds each type's name, description and examples (pgvector);
 * for a follow-up to Leo's clip the closest edit type says which way the change is made:
 * - model:    the edit model changes the clip (scores in `video_edit_type_models`, best first)
 * - face:     a face or person from the user's photo is put into the clip: an image model puts it into
 *             the clip's first frame, and a new clip of the same scene starts from that frame
 * - continue: the clip goes on from its last frame (a hint for the planner, as before)
 * - text, mute, trim, crop: done on the file itself with ffmpeg, free and exact (no AI model)
 * The planner still confirms a face or ffmpeg change (and fills in the words, length or shape), so a
 * request that asks for more than that one change goes to the edit model as before.
 *
 * Rules (checked by video-edit-type-catalog.spec.ts):
 * - ids are unique and stable (they are the database ids)
 * - every type has a description, 3+ examples (English and Hinglish, the way users type) and a route
 * - "model" types have needs (weights over the edit models' ratings in video-models.ts) and rank every
 *   edit model; the other routes use no edit model
 */
import { VIDEO_EDIT_MODEL, VIDEO_EDITING_ENABLED, type VideoModel } from '../video-models.js';
import type { VideoNeed } from '../video-router.js';
import { videoTypeScore, type VideoPromptTypeModel } from './video-prompt-type-catalog.js';

export const VIDEO_EDIT_ROUTES = ['model', 'face', 'continue', 'text', 'mute', 'trim', 'crop'] as const;
export type VideoEditRoute = (typeof VIDEO_EDIT_ROUTES)[number];
/** Changes made on the file with ffmpeg: no AI model, no cost. */
export type LocalEditRoute = Extract<VideoEditRoute, 'text' | 'mute' | 'trim' | 'crop'>;
export const LOCAL_EDIT_ROUTES: readonly LocalEditRoute[] = ['text', 'mute', 'trim', 'crop'];
export const isLocalEditRoute = (route: string): route is LocalEditRoute => (LOCAL_EDIT_ROUTES as readonly string[]).includes(route);

export interface VideoEditTypeSpec {
  // Number in the catalog (stable: it is the database id)
  id: number;
  name: string;
  route: VideoEditRoute;
  description: string;
  examples: string[];
  // "model" types: what matters for this change, weight per rating (relative); empty for the others
  needs: Partial<Record<VideoNeed, number>>;
}

const E = (id: number, name: string, route: VideoEditRoute, description: string, examples: string[], needs: Partial<Record<VideoNeed, number>> = {}): VideoEditTypeSpec => ({
  id,
  name,
  route,
  description,
  examples,
  needs,
});

export const FACE_EDIT_TYPE_ID = 1;

export const VIDEO_EDIT_TYPES: VideoEditTypeSpec[] = [
  E(FACE_EDIT_TYPE_ID, 'Face or person from a photo', 'face', 'Putting the face or the person from the user’s photo into the clip, in place of someone in it.',
    ['is face ko video wali ladki ki jagah laga do', 'put my face on the man in the video', 'video mein mera chehra lagao', 'replace the girl in the video with the person in this photo']),
  E(2, 'Clothes, colour or look', 'model', 'Changing clothes, colours, hair or how a person or thing looks in the clip.',
    ['shirt red kar do', 'make her dress blue', 'car ka colour black karo', 'give him sunglasses'],
    { adherence: 3, realism: 2, detail: 1 }),
  E(3, 'Add or remove something', 'model', 'Adding or removing an object, animal or person in the clip.',
    ['peeche se car hata do', 'add a dog next to him', 'table par phool rakh do', 'remove the people in the background'],
    { adherence: 3, realism: 2, detail: 1 }),
  E(4, 'Background, place, weather or light', 'model', 'Changing the background, the place, the weather or the light of the clip.',
    ['background beach ka kar do', 'make it night time', 'barish wala mausam kar do', 'change the background to a city street'],
    { realism: 3, adherence: 2, cinematic: 1 }),
  E(5, 'Style of the clip', 'model', 'Turning the clip into another look: cartoon, anime, black and white, painting.',
    ['isko cartoon bana do', 'make it anime style', 'black and white kar do', 'give it a vintage film look'],
    { animation: 2, adherence: 2, cinematic: 1 }),
  E(6, 'Camera or movement', 'model', 'Changing the camera move or how the people and things move.',
    ['camera zoom in karo', 'make him walk faster', 'slow motion kar do', 'add a drone shot feel'],
    { motion: 3, cinematic: 2, adherence: 1 }),
  E(7, 'Voice, language, music or sound', 'model', 'Changing what is said or heard: the spoken words or language, the voice, the music or sounds.',
    ['Hindi mein bulwao', 'change the music to something happy', 'awaaz ladki ki kar do', 'add birds chirping sound'],
    { audio: 3, adherence: 2 }),
  E(8, 'Continue the clip', 'continue', 'What happens next: the clip goes on from where it ended, or is made longer.',
    ['iska part 2 banao', 'aage badhao', 'make it longer, what happens next', 'continue the video']),
  E(9, 'Text or title on screen', 'text', 'Writing words on the clip: a title, a name, a caption or a brand name.',
    ['AK Khushboo likh do', 'add the text Happy Birthday Riya', 'neeche caption daalo', 'put my brand name on the video']),
  E(10, 'Remove the sound', 'mute', 'Taking the sound out of the clip: no voice, no music.',
    ['awaaz hata do', 'remove the sound', 'mute kar do', 'music nahi chahiye, bina awaaz ke do']),
  E(11, 'Make it shorter', 'trim', 'Cutting the clip down to fewer seconds.',
    ['isko 3 second ka kar do', 'cut it to 2 seconds', 'chhota kar do', 'sirf pehle 4 second rakho']),
  E(12, 'Change the shape', 'crop', 'Making the clip square, vertical for reels or wide.',
    ['square kar do', 'make it vertical for reels', 'instagram post ke liye 1:1 karo', 'make it widescreen 16:9']),
];

/** The edit models this server can use (none when editing is turned off). */
export const videoEditModels = (): VideoModel[] => (VIDEO_EDITING_ENABLED ? [VIDEO_EDIT_MODEL] : []);

/** Every edit model for a "model" type, best first (equal scores: cheaper, then faster); none for the other routes. */
export function videoEditTypeModels(t: Pick<VideoEditTypeSpec, 'route' | 'needs'>, models: VideoModel[] = videoEditModels()): VideoPromptTypeModel[] {
  if (t.route !== 'model') return [];
  return models
    .map((m) => ({ m, score: videoTypeScore(m, t.needs) }))
    .sort((a, b) => b.score - a.score || a.m.usdPerSecond - b.m.usdPerSecond || a.m.seconds - b.m.seconds)
    .map(({ m, score }) => ({ id: m.id, score }));
}

/** What is embedded for an edit type: said to be a change to an existing video, so new-video requests sit far from it. */
export function videoEditTypeText(t: Pick<VideoEditTypeSpec, 'name' | 'description' | 'examples'>): string {
  return `Change to an existing video: ${t.name}. ${t.description}\nExamples:\n${t.examples.map((e) => `- ${e}`).join('\n')}`;
}
