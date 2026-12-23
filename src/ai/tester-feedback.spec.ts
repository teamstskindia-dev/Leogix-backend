import { describe, expect, it, vi } from 'vitest';
import { inUserLanguage, isImageRequest, looksLikeImagePrompt, refusesMedia, withoutModelNames } from '../images/image-intent.js';
import { SYSTEM_PROMPT } from './models.js';
import { asksVideoChange, wantsSound } from '../videos/video-intent.js';
import { VideoGenerationService } from '../videos/video-generation.service.js';
import { ImageGenerationService } from '../images/image-generation.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { loadOpenRouterSettings } from '../llm/openrouter.settings.js';
import { mediaNote, withMediaNotes } from './ai.service.js';

// Word rules and planners, checked against a tester's real messages (Nov 2026)
describe('refusesMedia', () => {
  it.each([
    "Don't create any image it's an order",
    'do not generate images',
    'stop generating',
    'Brother before creating any image it will be good to discuss before creating it',
    'image mat banao',
    'abhi kuch mat banao',
    'pehle baat karte hain',
    'अभी इमेज मत बनाओ',
  ])('"%s" says not to make anything', (t) => expect(refusesMedia(t)).toBe(true));

  it.each([
    'logo banao red aur white',
    'Yee video achi nahi lagi, dusri banao',
    "make the logo but don't make it red",
    'Drone shot should be real yee sab nhi dikhana nature vagera',
    'अपना लोगो बनाओ',
  ])('"%s" is not a refusal', (t) => expect(refusesMedia(t)).toBe(false));
});

describe('asksVideoChange (right after a video)', () => {
  it.each([
    'Bhai, Hindi mein Hindi chahiye Hindi. Hindi news, Hindi audio.',
    'Iski audio bhi English chal rahi hai, Hindi audio chahiye',
    'Drone shot should be real yee sab nhi dikhana nature vagera',
    'isko 10 second ka karo',
  ])('"%s" asks for a changed clip', (t) => expect(asksVideoChange(t)).toBe(true));

  it.each(['isme audio Hindi mein hai kya?', 'Okay?', 'thanks bhai', 'how to edit audio in a video'])('"%s" does not', (t) =>
    expect(asksVideoChange(t)).toBe(false),
  );
});

describe('sound and language', () => {
  it('narration, voiceover and a news anchor want sound', () => {
    expect(wantsSound('add audio of the narations given in the story board in hindi')).toBe(true);
    expect(wantsSound('anchor news hindi language mee bolni chiye')).toBe(true);
    expect(wantsSound('make a voiceover for it')).toBe(true);
  });

  it('a Hinglish request never gets an English caption', () => {
    expect(inUserLanguage('Iski ekdam behtareen si drone video bana de', "Here's your amazing drone video!", 'Ye raha aapka video!')).toBe('Ye raha aapka video!');
    expect(inUserLanguage('Iski ekdam behtareen si drone video bana de', 'Ye raha aapka drone video!', 'x')).toBe('Ye raha aapka drone video!');
    expect(inUserLanguage('make a drone video', "Here's your drone video!", 'x')).toBe("Here's your drone video!");
  });

  it('existing picture requests still work', () => {
    expect(isImageRequest('logo bana do Bharat Times ka')).toBe(true);
  });

  it('a reply or note never names the AI model; the useful part stays', () => {
    // The note a tester saw (22 Dec 2026): the whole sentence goes, nothing is left to show
    expect(inUserLanguage('isko 480p mein banao', 'Video 480p ke bajaye Veo model se banega, jo lip-sync ke liye behtar hai.', '')).toBe('');
    expect(inUserLanguage('face bhi dikhao', 'Grok se edit ho gaya!', 'Ye raha aapka video!')).toBe('Ye raha aapka video!');
    expect(withoutModelNames('Ye raha aapka video! Wan 3.0 cartoon ke liye best hai.')).toBe('Ye raha aapka video!');
    expect(withoutModelNames("Here's your clip. Made with Gemini Omni and Nano Banana.")).toBe("Here's your clip.");
    expect(withoutModelNames('This AI model handles motion well.')).toBe('');
    // The important note stays
    const brand = 'Brand ka naam screen par exact likha aana mushkil hai, thoda alag dikh sakta hai.';
    expect(inUserLanguage('Amul ka ad video banao', brand, '')).toBe(brand);
    // A name the user wrote is what they asked about, not the tool that made it
    expect(inUserLanguage('Gemini rashi ke log kaise hote hai video banao', 'Ye raha Gemini rashi ka video!', 'x')).toBe('Ye raha Gemini rashi ka video!');
    expect(withoutModelNames('Ye raha fashion model ka video!', 'fashion model ki ramp walk video')).toBe('Ye raha fashion model ka video!');
    // A word that only contains a name stays
    expect(withoutModelNames('A swan wanders by the lake.')).toBe('A swan wanders by the lake.');
  });
});

describe('media notes for the chat history', () => {
  it('marks only the replies that carried a picture or video, in order', () => {
    const msgs = [
      { role: 'user', content: 'logo banao' },
      { role: 'assistant', content: 'Ye raha logo!' },
      { role: 'user', content: 'video banao' },
      { role: 'assistant', content: 'Sir, kya dikhana hai?' },
      { role: 'assistant', content: 'Ye raha logo!' },
    ];
    const out = withMediaNotes(msgs, [
      { content: 'Ye raha logo!', media: [{ kind: 'image', mimeType: 'image/png', prompt: 'logo one' }] },
      { content: 'Ye raha logo!', media: [{ kind: 'image', mimeType: 'image/png', prompt: 'logo two' }] },
    ]);
    expect(out[1].content).toContain('It shows: logo one');
    expect(out[3].content).toBe('Sir, kya dikhana hai?');
    expect(out[4].content).toContain('It shows: logo two');
  });

  it('names GIFs and videos', () => {
    expect(mediaNote([{ kind: 'image', mimeType: 'image/gif', prompt: null }])).toBe('[Leo created a GIF in this reply and the user saw it]');
    expect(mediaNote([{ kind: 'video', mimeType: 'video/mp4', prompt: 'x' }])).toContain('a video in this reply');
  });
});

describe("planners look at the user's picture", () => {
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };

  it('the video planner gets the photo, and use_picture:false is kept', async () => {
    const complete = vi.fn(async (_p: any) => ({ content: JSON.stringify({ prompt: 'p', reply: 'Ye raha aapka video!', use_picture: false }) }));
    const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings as any, loadRoutingConfig({}));
    const plan = await svc.plan('is storyboard ki video banao', true, 'r', 'pro', {}, '', 'data:image/jpeg;base64,AAA');
    const user = complete.mock.calls[0][0].messages.at(-1);
    expect(user.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } });
    expect(plan.usePicture).toBe(false);
  });

  it('if the planner cannot look at the picture, it plans from the words', async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error('image input not supported'))
      .mockResolvedValueOnce({ content: JSON.stringify({ prompt: 'p', reply: 'Ye raha aapka video!' }) });
    const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings as any, loadRoutingConfig({}));
    const plan = await svc.plan('isko animate karo', true, 'r', 'pro', {}, '', 'data:image/jpeg;base64,AAA');
    expect(plan.method).toBe('llm');
    expect(typeof complete.mock.calls[1][0].messages.at(-1).content).toBe('string');
  });

  it('the image planner sees the drawing to edit', async () => {
    const complete = vi.fn(async (_p: any) => ({ content: JSON.stringify({ prompt: 'p', reply: 'r' }), finishReason: 'stop', servedModel: 'x', usage: {} }));
    const svc = new ImageGenerationService({ isConfigured: () => true, complete } as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), loadRoutingConfig({}));
    await svc.plan('isko design kar as per drawing', 1, 'r', 'pro', {}, '', ['data:image/jpeg;base64,PLAN']);
    const call = complete.mock.calls[0][0];
    expect(call.messages.at(-1).content[1].image_url.url).toBe('data:image/jpeg;base64,PLAN');
    expect(call.messages[0].content).toContain('floor plan, drawing or sketch');
  });
});

describe('a pasted image prompt is a picture request (no "create" in it)', () => {
  const BILLBOARD =
    'A photorealistic large outdoor billboard on a highway, late afternoon golden hour lighting. The billboard structure is metal with two poles, standing tall on the side of a busy Indian highway with blue sky.';

  it.each([
    BILLBOARD,
    'An aerial view of a quiet Kerala backwater village at sunrise, soft light, highly detailed, 8k',
    'Bharat Times newsroom interior, cinematic lighting, shallow focus, 35mm lens, ultra-detailed',
  ])('"%s" makes a picture', (t) => expect(isImageRequest(t)).toBe(true));

  it.each([
    'I am from real estate background create a diwali wish video cinematic shot plus emotional and that should not look ai video',
    'Can you explain what golden hour lighting and depth of field mean in photography?',
    'Shot 1: close-up of hands, soft light\nShot 2: wide-angle of the studio, golden hour\nShot 3: 50mm lens on the logo\nShot 4: ending',
    'A good marketing plan for my real estate company with lead generation ideas for investors',
  ])('"%s" is not', (t) => expect(looksLikeImagePrompt(t)).toBe(false));
});

describe('honest replies', () => {
  it('Leo is never told to say it cannot create images', () => {
    expect(SYSTEM_PROMPT).toContain("Never tell the user you can't create images");
    expect(SYSTEM_PROMPT).not.toContain("You can't create a picture");
  });

  it('the image planner says so when it keeps a "hot clothes" request tasteful', async () => {
    const complete = vi.fn(async (_p: any) => ({ content: JSON.stringify({ prompt: 'p', reply: 'r' }), finishReason: 'stop', servedModel: 'x', usage: {} }));
    const svc = new ImageGenerationService({ isConfigured: () => true, complete } as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), loadRoutingConfig({}));
    await svc.plan('In hot clothes', 0, 'r', 'pro', {}, '');
    const guide = complete.mock.calls[0][0].messages[0].content;
    expect(guide).toContain('"hot clothes"');
    expect(guide).toContain('Never pretend it is exactly what was asked');
  });
});
