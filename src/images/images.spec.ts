import { blockedImageReply, ImageBlockedError, ImageGenerationService, mediaPlannerModel } from './image-generation.service.js';
import { asksForCode, guessAspectRatio, guessImageStyle, isImageEditRequest, isImageRequest } from './image-intent.js';
import { affordableImageModels, closestAspect, findImageModel, imageBudgetUsd, IMAGE_MODELS, IMAGE_MODELS_BY_STYLE, IMAGE_STYLES, pickImageModels } from './image-models.js';
import { imageProgressLabel } from '../ai/ai.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { loadOpenRouterSettings } from '../llm/openrouter.settings.js';

describe('isImageRequest', () => {
  it.each([
    'create an image of a red panda reading a book',
    'Generate a logo for my coffee shop called Brew Bros',
    'make me a YouTube thumbnail about Bitcoin crashing',
    'draw a dragon flying over Mumbai',
    'image of a sunset at Goa beach',
    'ek cute billi ki image banao',
    'mere cafe ka logo bana do',
    'Diwali ka poster design karo',
    'mujhe ek phone wallpaper chahiye mountains wala',
    'एक बिल्ली की तस्वीर बनाओ',
    // Polite requests that say what to make are still requests
    'can you generate an image of a cat',
    'could you make a logo for my cafe',
    'can u create a cute panda image',
    'can you draw a dragon',
  ])('creates: %s', (q) => expect(isImageRequest(q)).toBe(true));

  it.each([
    'what is in this image?',
    'describe this picture',
    'how to make a logo in Canva',
    'write a prompt for Midjourney to create an image of a cat',
    'what is a mutual fund?',
    'is image me kya likha hai',
    'explain how image compression works',
    'make a list of 5 healthy breakfasts',
    // Asking whether Leo can, not asking it to
    'can u generate image tell me 1 word yes or no',
    'can you generate images?',
    'are you able to create pictures',
    'do you make logos?',
    'kya tum image generate kar sakte ho',
    'can you draw?',
  ])('does not create: %s', (q) => expect(isImageRequest(q)).toBe(false));
});

describe('isImageEditRequest (with a picture attached or just made)', () => {
  it.each(['remove the background', 'make it anime style', 'isko ghibli style bana do', 'change the shirt colour to red', 'make it darker', 'can you make it night time?'])(
    'edits: %s',
    (q) => expect(isImageEditRequest(q)).toBe(true),
  );
  it.each(['can you edit images?', 'what is in this photo?', 'describe it', 'who is this person', 'kya likha hai isme'])('does not edit: %s', (q) =>
    expect(isImageEditRequest(q)).toBe(false),
  );
});

describe('word rules for the kind and shape of picture', () => {
  it('guesses the kind', () => {
    expect(guessImageStyle('a logo for my bakery')).toBe('logo');
    expect(guessImageStyle('YouTube thumbnail saying "TOP 5 PHONES"')).toBe('text');
    expect(guessImageStyle('anime girl in the rain')).toBe('illustration');
    expect(guessImageStyle('a man walking in Delhi at night')).toBe('photo');
  });
  it('guesses the shape', () => {
    expect(guessAspectRatio('YouTube thumbnail about cricket')).toBe('16:9');
    expect(guessAspectRatio('instagram story background')).toBe('9:16');
    expect(guessAspectRatio('event poster')).toBe('3:4');
    expect(guessAspectRatio('a cat')).toBe('1:1');
  });
});

describe('pickImageModels', () => {
  it('gives Pro the best model for each kind, and free users the best one within their budget', () => {
    expect(pickImageModels('photo', 'pro')[0].id).toBe('google/gemini-nano-banana-2.1');
    expect(pickImageModels('text', 'pro')[0].id).toBe('openai/gpt-image-2.5-sunburst');
    expect(pickImageModels('illustration', 'pro')[0].id).toBe('black-forest-labs/flux-3-image');
    expect(pickImageModels('logo', 'pro')[0].id).toBe('recraft/recraft-v4.1');
    // Free: up to $0.04 for photos and edits (Nano Banana 2.1), $0.02 for everything else
    expect(pickImageModels('photo', 'free')[0].id).toBe('google/gemini-nano-banana-2.1');
    expect(pickImageModels('edit', 'free')[0].id).toBe('google/gemini-nano-banana-2.1');
    expect(pickImageModels('text', 'free')[0].id).toBe('openai/gpt-image-2.5-sunburst');
    expect(pickImageModels('illustration', 'free')[0].id).toBe('openai/gpt-image-2.5-sunburst');
    const freeLimit = (style: string) => (style === 'photo' || style === 'edit' ? 0.04 : 0.02);
    for (const tier of ['free', 'pro'] as const)
      for (const style of IMAGE_STYLES) for (const m of pickImageModels(style, tier)) expect(m.estCostUsd).toBeLessThanOrEqual(tier === 'free' ? freeLimit(style) : 0.1);
  });

  it('free budgets: photos and edits get more, other kinds stay cheap, and env vars change both', () => {
    expect(imageBudgetUsd('free', {})).toBe(0.02);
    expect(imageBudgetUsd('free', {}, 'logo')).toBe(0.02);
    expect(imageBudgetUsd('free', {}, 'photo')).toBe(0.04);
    expect(imageBudgetUsd('free', {}, 'edit')).toBe(0.04);
    expect(imageBudgetUsd('free', { IMAGE_MAX_COST_FREE_PHOTO_USD: '0.02' }, 'photo')).toBe(0.02);
    // The photo budget never drops below the general one
    expect(imageBudgetUsd('free', { IMAGE_MAX_COST_FREE_USD: '0.05', IMAGE_MAX_COST_FREE_PHOTO_USD: '0.01' }, 'photo')).toBe(0.05);
    expect(imageBudgetUsd('pro', {}, 'photo')).toBe(0.1);
    expect(imageBudgetUsd('guest', {}, 'photo')).toBe(0);
  });

  it('every kind of picture has models for both plans, and every catalog model is ranked somewhere', () => {
    for (const style of IMAGE_STYLES) for (const tier of ['free', 'pro'] as const) expect(pickImageModels(style, tier).length).toBeGreaterThan(0);
    const ranked = new Set(Object.values(IMAGE_MODELS_BY_STYLE).flat().map((m) => m.id));
    for (const m of IMAGE_MODELS) expect(ranked.has(m.id) || m.id.includes('flash-lite') || m.id.includes('krea-2-large') || m.id.includes('mai-image-2.6') || m.id.includes('gpt-image-1-mini')).toBe(true);
    expect(IMAGE_MODELS.length).toBeGreaterThanOrEqual(20);
  });

  it('the planner may choose from every model the plan can afford', () => {
    expect(affordableImageModels('free', false).map((m) => m.id)).toEqual(
      expect.arrayContaining(['openai/gpt-image-2.5-sunburst', 'black-forest-labs/flux-3-image-klein', 'recraft/recraft-v4.1-flash', 'bytedance-seed/seedream-5-0-flash']),
    );
    expect(affordableImageModels('pro', false).length).toBeGreaterThan(affordableImageModels('free', false).length);
    // Editing needs models that read pictures (Recraft Flash doesn't)
    expect(affordableImageModels('free', true).some((m) => m.id === 'recraft/recraft-v4.1-flash')).toBe(false);
  });

  it('maps a shape a model lacks to its closest one', () => {
    const mini = findImageModel('openai/gpt-image-1-mini')!;
    expect(closestAspect(mini, '16:9')).toBe('3:2');
    expect(closestAspect(mini, '9:16')).toBe('2:3');
    expect(closestAspect(mini, '1:1')).toBe('1:1');
  });
  it('only uses models that accept pictures for edits', () => {
    for (const tier of ['free', 'pro'] as const) for (const m of pickImageModels('edit', tier)) expect(m.acceptsImages).toBe(true);
  });
});

describe('ImageGenerationService', () => {
  const make = (planner?: string | Error) => {
    const client = {
      isConfigured: () => true,
      complete: vi.fn(async () => {
        if (planner instanceof Error) throw planner;
        return { content: planner ?? '{}', finishReason: 'stop', servedModel: 'x', usage: {} };
      }),
    };
    const service = new ImageGenerationService(client as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), loadRoutingConfig({}));
    const fetchImpl = vi.fn();
    service.fetchImpl = fetchImpl as any;
    return { service, client, fetchImpl };
  };
  const ok = (cost = 0.018) => ({ ok: true, status: 200, json: async () => ({ data: [{ b64_json: Buffer.from('img').toString('base64'), media_type: 'image/jpeg' }], usage: { cost } }) });
  const fail = (status: number, message: string) => ({ ok: false, status, json: async () => ({ error: { message } }) });

  it('plans with the small model: kind, shape, detailed prompt and a reply in the user’s language', async () => {
    const { service } = make(JSON.stringify({ style: 'text', aspect_ratio: '16:9', prompt: 'Bold YouTube thumbnail with the words "TOP 5 PHONES"', reply: 'Ye raha aapka thumbnail!', blocked: false }));
    const plan = await service.plan('top 5 phones ka youtube thumbnail banao', 0, 'r1');
    expect(plan).toMatchObject({ style: 'text', aspectRatio: '16:9', reply: 'Ye raha aapka thumbnail!', blocked: false, method: 'llm' });
  });

  it('uses the model the planner picked for the prompt, with the ranked backups after it', async () => {
    const { service, client } = make(JSON.stringify({ style: 'illustration', aspect_ratio: '16:9', model: 'krea/krea-2-medium-turbo', prompt: 'p', reply: 'r', blocked: false }));
    const plan = await service.plan('anime style city at night', 0, 'r', 'free');
    expect(plan.modelId).toBe('krea/krea-2-medium-turbo');
    expect(service.modelsToTry(plan, 'free').map((m) => m.id)).toEqual(['krea/krea-2-medium-turbo', 'openai/gpt-image-2.5-sunburst']);
    // The planner saw the models this plan can afford, with what each is best at
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('krea/krea-2-medium-turbo:');
    expect(system).not.toContain('google/gemini-3.1-flash-image:'); // $0.067: above the free budget
  });

  it('ignores a model the plan can’t afford or that doesn’t exist, and uses the ranked best instead', async () => {
    for (const bad of ['google/gemini-3-pro-image', 'made-up/model']) {
      const { service } = make(JSON.stringify({ style: 'photo', aspect_ratio: '1:1', model: bad, prompt: 'p', reply: 'r', blocked: false }));
      const plan = await service.plan('a cat on a sofa', 0, 'r', 'free');
      expect(plan.modelId).toBe('google/gemini-nano-banana-2.1');
    }
  });

  it('free users: a "photos only" model is offered to the planner but refused for other kinds', async () => {
    const { service, client } = make(JSON.stringify({ style: 'illustration', aspect_ratio: '1:1', model: 'google/gemini-nano-banana-2.1', prompt: 'p', reply: 'r', blocked: false }));
    const plan = await service.plan('anime girl in the rain', 0, 'r', 'free');
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toMatch(/google\/gemini-nano-banana-2\.1:.*photos only/);
    expect(system).not.toMatch(/openai\/gpt-image-2\.5-sunburst:.*photos only/);
    // Illustration on the free plan: Nano Banana is above its $0.02, so the ranked best is used
    expect(plan.modelId).toBe('openai/gpt-image-2.5-sunburst');
    expect(service.modelsToTry({ ...plan, modelId: 'google/gemini-nano-banana-2.1' }, 'free')[0].id).not.toBe('google/gemini-nano-banana-2.1');
  });

  it('free users: the planner may pick Nano Banana for a photo, and a chosen style hides "photos only" models', async () => {
    const photo = make(JSON.stringify({ style: 'photo', aspect_ratio: '1:1', model: 'google/gemini-nano-banana-2.1', prompt: 'p', reply: 'r', blocked: false }));
    expect((await photo.service.plan('a man walking in Delhi at night', 0, 'r', 'free')).modelId).toBe('google/gemini-nano-banana-2.1');
    const logo = make(JSON.stringify({ style: 'logo', aspect_ratio: '1:1', model: 'recraft/recraft-v4.1-flash', prompt: 'p', reply: 'r', blocked: false }));
    await logo.service.plan('logo for my cafe', 0, 'r', 'free', { style: 'logo' });
    expect((logo.client.complete.mock.calls[0] as any)[0].messages[0].content).not.toContain('google/gemini-nano-banana-2.1:');
  });

  it('gives the planner a prompt tip per model and the Hindi-text rule', async () => {
    const { service, client } = make('{}');
    await service.plan('diwali ka poster banao "शुभ दीपावली" likh ke', 0, 'r', 'pro');
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toMatch(/recraft\/recraft-v4\.1:.*prompt tip: short and specific/);
    expect(system).toMatch(/qwen\/qwen-image-2\.1-pro:.*prompt tip: exact words in double quotes/);
    expect(system).toContain('Hindi (Devanagari) or another non-Latin script → a qwen model');
  });

  it('plans with a capable model: Claude Haiku by default, the free classifier in free mode, IMAGE_PLANNER_MODEL wins', async () => {
    expect(mediaPlannerModel(loadRoutingConfig({}), '')).toBe('anthropic/claude-haiku-5.5');
    expect(mediaPlannerModel(loadRoutingConfig({ ROUTER_FREE_MODE: 'true' }), '')).toBe(loadRoutingConfig({ ROUTER_FREE_MODE: 'true' }).classifier.llmModel);
    expect(mediaPlannerModel(loadRoutingConfig({}), 'google/gemini-2.5-flash')).toBe('google/gemini-2.5-flash');
  });

  it('the style and shape the user picked win over the planner', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', aspect_ratio: '1:1', model: 'openai/gpt-image-2.5-sunburst', prompt: 'p', reply: 'r', blocked: false }));
    const plan = await service.plan('a cat', 0, 'r', 'pro', { style: 'illustration', aspectRatio: '9:16' });
    expect(plan).toMatchObject({ style: 'illustration', aspectRatio: '9:16' });
    expect((client.complete.mock.calls[0] as any)[0].messages[0].content).toContain('The user chose the style "illustration" and the shape 9:16');
  });

  it('asks for a transparent background only on models that support one', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValue(ok());
    const logo = { style: 'logo' as const, aspectRatio: '1:1' as const, prompt: 'logo', reply: '', blocked: false, method: 'llm' as const, transparent: true };
    await service.generate({ ...logo, modelId: 'openai/gpt-image-2.5-sunburst' }, 'pro');
    await service.generate({ ...logo, modelId: 'recraft/recraft-v4.1' }, 'pro');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).background).toBe('transparent');
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).background).toBeUndefined();
  });

  it('tells the user what is being made, never which model', () => {
    expect(imageProgressLabel({ style: 'illustration', aspectRatio: '16:9' })).toBe('Creating a wide illustration…');
    expect(imageProgressLabel({ style: 'text', aspectRatio: '9:16' })).toBe('Creating a tall design with text…');
    expect(imageProgressLabel({ style: 'edit', aspectRatio: '1:1' })).toBe('Editing your picture…');
  });

  it('falls back to word rules when the planner fails, and edits stay edits', async () => {
    const { service } = make(new Error('timeout'));
    expect(await service.plan('a logo for my bakery', 0, 'r')).toMatchObject({ style: 'logo', method: 'rules', prompt: 'a logo for my bakery' });
    expect((await service.plan('make it anime', 1, 'r')).style).toBe('edit');
  });

  it('sends model, prompt, shape and the model’s settings, and returns the picture with its cost', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValue(ok(0.018));
    const image = await service.generate({ style: 'photo', aspectRatio: '9:16', prompt: 'a cat', reply: '', blocked: false, method: 'llm', modelId: 'bytedance-seed/seedream-5-0-flash' }, 'free');
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/images');
    expect(body).toMatchObject({ model: 'bytedance-seed/seedream-5-0-flash', prompt: 'a cat', aspect_ratio: '9:16', resolution: '1K' });
    expect(image).toMatchObject({ mediaType: 'image/jpeg', costUsd: 0.018, fallbackCount: 0 });
    expect(image.data.toString()).toBe('img');
  });

  it('passes pictures to edit as references', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValue(ok());
    await service.generate({ style: 'edit', aspectRatio: '1:1', prompt: 'remove background', reply: '', blocked: false, method: 'llm' }, 'pro', ['data:image/png;base64,AAA']);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).input_references).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }]);
  });

  it('tries the backup model when the first one fails', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValueOnce(fail(503, 'provider overloaded')).mockResolvedValueOnce(ok());
    const image = await service.generate({ style: 'photo', aspectRatio: '1:1', prompt: 'a cat', reply: '', blocked: false, method: 'llm' }, 'pro');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(image.fallbackCount).toBe(1);
  });

  it('does not retry content the image model refused, and keeps what the provider said', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValue(fail(400, 'Seedream blocked this request through content moderation.'));
    const err = await service.generate({ style: 'photo', aspectRatio: '1:1', prompt: 'Doraemon', reply: '', blocked: false, method: 'llm' }, 'free').catch((e) => e);
    expect(err).toBeInstanceOf(ImageBlockedError);
    expect(err.detail).toBe('google/gemini-nano-banana-2.1: Seedream blocked this request through content moderation.');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a parameter error is not mistaken for a content block: the backup model is tried', async () => {
    const { service, fetchImpl } = make();
    fetchImpl.mockResolvedValueOnce(fail(400, 'aspect_ratio 21:9 not allowed for this model')).mockResolvedValueOnce(ok());
    const image = await service.generate({ style: 'photo', aspectRatio: '1:1', prompt: 'a cat', reply: '', blocked: false, method: 'llm' }, 'free');
    expect(image.fallbackCount).toBe(1);
  });

  it('explains a block (usually a copyrighted character) in the user’s language, with an original idea', () => {
    expect(blockedImageReply('Create an image of Doraemon sitting on a tree')).toMatch(/copyrighted character.*original character/s);
    expect(blockedImageReply('doraemon ki image banao')).toMatch(/^Ye image nahi ban paayi/);
    expect(blockedImageReply('डोरेमोन की तस्वीर बनाओ')).toMatch(/^यह इमेज नहीं बन पाई/);
  });
});

describe('ImageGenerationService.intent after a video', () => {
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
  const answering = (action: string) =>
    new ImageGenerationService({ isConfigured: () => true, complete: async () => ({ content: JSON.stringify({ action }) }) } as any, settings as any, loadRoutingConfig({}));

  it('keeps "edit" when the change is to Leo\'s video (no picture in the chat), so it becomes a video', async () => {
    expect(await answering('edit').intent('camera angles aur zoom daalo', '', false, 'r', true)).toBe('edit');
  });

  it('with no picture and no video, "edit" is a new picture as before', async () => {
    expect(await answering('edit').intent('make it darker', '', false, 'r')).toBe('create');
  });
});

describe('asksForCode', () => {
  it.each([
    'mujhe ek php ka page bana ke do with modern design and layout',
    'create a landing page with a hero banner and modern design',
    'html css se ek portfolio website bana do',
    'react me login form with modern UI banao',
    'build me a dashboard layout in tailwind',
    'ek todo app bana do javascript me',
  ])('is code, never a picture: %s', (text) => {
    expect(asksForCode(text)).toBe(true);
    expect(isImageRequest(text)).toBe(false);
  });

  it.each([
    'mere website ka logo bana do',
    'create an image of a modern office',
    'is landing page ka mockup image bana do',
    'app icon design karo',
  ])('a picture named outright is still a picture: %s', (text) => {
    expect(asksForCode(text)).toBe(false);
  });
});
