import { blockedImageReply, ImageBlockedError, ImageGenerationService, mediaPlannerModel } from './image-generation.service.js';
import { asksForCode, guessAspectRatio, guessImageStyle, isImageEditRequest, isImageRequest, wantsHighRes, wantsIllustration } from './image-intent.js';
import { affordableImageModels, ALL_IMAGE_MODELS, closestAspect, findImageModel, imageBudgetUsd, IMAGE_MODELS, IMAGE_MODELS_BY_STYLE, IMAGE_STYLES, largestResolution, photoModelsFirst, pickImageModels } from './image-models.js';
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
  it('knows a picture that must be big to look sharp: only a group photo or a crowd, not "hd" or "4K" alone', () => {
    for (const t of [
      'ek hd image generate krke do jismein ek corporate office ke complete team ki group photo ho rehi hai and almost 500 employees hai',
      'a crowd at a cricket stadium',
      'office ki team photo bana do',
      '50 logon ki photo',
      'shaadi mein bheed wali photo',
      'भीड़ वाली फोटो बनाओ',
    ]) {
      expect(wantsHighRes(t), t).toBe(true);
    }
    // One subject is sharp at the usual size, which is already HD
    for (const t of [
      'ek bird ki tree pe ek hd image generate krke do',
      'ek bird ki image on tree banao high resolution ki achi clearity ke sath',
      'ek achi quality ki image bana ke do ek corporate guy ki work krte hue office mein',
      '4k wallpaper of mountains',
      'high quality photo of a temple',
      'a cat on a sofa',
      'a logo for my bakery',
      'koi bhed bhav nahi',
    ]) {
      expect(wantsHighRes(t), t).toBe(false);
    }
  });
});

describe('pickImageModels', () => {
  it('gives Pro the best model for each kind, and free users the best one within their budget', () => {
    expect(pickImageModels('photo', 'pro')[0].id).toBe('google/gemini-nano-banana-2.1');
    // GPT Image 2.6 Sunburst: the benchmark's best at text, same price as 2.5
    expect(pickImageModels('text', 'pro')[0].id).toBe('openai/gpt-image-2.6-sunburst');
    expect(pickImageModels('illustration', 'pro')[0].id).toBe('black-forest-labs/flux-3-image');
    expect(pickImageModels('logo', 'pro')[0].id).toBe('recraft/recraft-v4.1');
    // Free: up to $0.04 for photos and edits (Nano Banana 2.1), $0.02 for everything else
    expect(pickImageModels('photo', 'free')[0].id).toBe('google/gemini-nano-banana-2.1');
    expect(pickImageModels('edit', 'free')[0].id).toBe('google/gemini-nano-banana-2.1');
    expect(pickImageModels('text', 'free')[0].id).toBe('openai/gpt-image-2.6-sunburst');
    expect(pickImageModels('illustration', 'free')[0].id).toBe('openai/gpt-image-2.6-sunburst');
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
    for (const m of IMAGE_MODELS) expect(ranked.has(m.id) || m.id.includes('flash-lite') || m.id.includes('krea-2-large') || m.id.includes('mai-image-2.6') || m.id.includes('mai-image-2.7')).toBe(true);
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
    const krea = findImageModel('krea/krea-2-medium')!;
    expect(closestAspect(krea, '3:4')).toBe('2:3');
    expect(closestAspect(krea, '21:9')).toBe('16:9');
    expect(closestAspect(krea, '1:1')).toBe('1:1');
  });

  it('never calls a model OpenRouter no longer lists (retired), but keeps it for old logs', () => {
    for (const id of ['openai/gpt-image-1-mini', 'x-ai/grok-imagine-image-quality']) {
      expect(ALL_IMAGE_MODELS.some((m) => m.id === id && m.retired)).toBe(true);
      expect(findImageModel(id)).toBeUndefined();
      for (const style of IMAGE_STYLES) for (const tier of ['free', 'pro'] as const) expect(pickImageModels(style, tier).some((m) => m.id === id)).toBe(false);
    }
  });
  it('only uses models that accept pictures for edits', () => {
    for (const tier of ['free', 'pro'] as const) for (const m of pickImageModels('edit', tier)) expect(m.acceptsImages).toBe(true);
  });

  it('photos and edits put Nano Banana, then GPT Image 2.6 Sunburst, first; other kinds stay as they are', () => {
    const ids = ['openai/gpt-image-2.6-sunburst', 'microsoft/mai-image-2.7', 'google/gemini-nano-banana-2.1', 'bytedance-seed/seedream-5-5'];
    const order = (style: Parameters<typeof photoModelsFirst>[0]) => photoModelsFirst(style, ids, (id) => id);
    expect(order('photo')).toEqual(['google/gemini-nano-banana-2.1', 'openai/gpt-image-2.6-sunburst', 'microsoft/mai-image-2.7', 'bytedance-seed/seedream-5-5']);
    expect(order('edit')).toEqual(order('photo'));
    for (const style of ['text', 'logo', 'illustration'] as const) expect(order(style)).toEqual(ids);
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

  it('a planner answer in prose is not a plan: asked again (words only, then the backup model) before the word rules', async () => {
    const { service, client } = make();
    const prose = { content: "I can't generate or edit images in this chat. Here are the exact changes to make…", finishReason: 'stop', servedModel: 'x', usage: {} };
    const plan = { content: JSON.stringify({ style: 'photo', prompt: 'Move the lamp to the left table', reply: 'Here is your edited picture!' }), finishReason: 'stop', servedModel: 'x', usage: {} };
    client.complete.mockResolvedValueOnce(prose).mockResolvedValueOnce(plan);
    const result = await service.plan('give edit image.', 1, 'r', 'pro', {}, 'Leo: The fix: …', ['data:image/jpeg;base64,AAA']);
    expect(result).toMatchObject({ method: 'llm', prompt: 'Move the lamp to the left table', reply: 'Here is your edited picture!' });
    // First with the picture, then from the words alone
    expect(client.complete.mock.calls.map((c: any) => Array.isArray(c[0].messages[1].content))).toEqual([true, false]);
    // Prose every time: the backup model is asked too, then the word rules
    const prosy = make();
    prosy.client.complete.mockResolvedValue(prose);
    expect((await prosy.service.plan('give edit image.', 1, 'r', 'pro', {}, '', ['data:image/jpeg;base64,AAA'])).method).toBe('rules');
    expect(new Set(prosy.client.complete.mock.calls.map((c: any) => c[0].model)).size).toBe(2);
  });

  it('tells the planner the language of the reply from the last message, not from the chat before', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', prompt: 'p', reply: 'r' }));
    await service.plan('give edit image.', 0, 'r', 'pro', {}, 'Leo: Hello Asha, …');
    await service.plan('ek logo bana do', 0, 'r', 'pro');
    await service.plan('एक बिल्ली की तस्वीर बनाओ', 0, 'r', 'pro');
    const systems = client.complete.mock.calls.map((c: any) => c[0].messages[0].content as string);
    expect(systems[0]).toContain('LAST message is in English');
    expect(systems[1]).toContain('LAST message is in Hinglish');
    expect(systems[2]).toContain('LAST message is in Hindi');
  });

  it('the planner thinks hard, with room in max_tokens for the thinking plus its answer', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', prompt: 'p', reply: 'r' }));
    await service.plan('a cat on a sofa', 0, 'r', 'free');
    await service.plan('remove the background', 1, 'r', 'free', {}, '', ['data:image/png;base64,AAA']);
    expect(client.complete.mock.calls.map((c: any) => c[0].reasoningEffort)).toEqual(['high', 'high']);
    // (600 tokens let the thinking use them all up: empty or cut answers)
    for (const c of client.complete.mock.calls as any[]) expect(c[0].maxTokens).toBeGreaterThanOrEqual(8000);
  });

  it('uses the model the planner picked for the prompt, with the ranked backups after it', async () => {
    const { service, client } = make(JSON.stringify({ style: 'illustration', aspect_ratio: '16:9', model: 'krea/krea-2-medium-turbo', prompt: 'p', reply: 'r', blocked: false }));
    const plan = await service.plan('anime style city at night', 0, 'r', 'free');
    expect(plan.modelId).toBe('krea/krea-2-medium-turbo');
    expect(service.modelsToTry(plan, 'free').map((m) => m.id)).toEqual(['krea/krea-2-medium-turbo', 'openai/gpt-image-2.6-sunburst']);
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
    expect(system).not.toMatch(/openai\/gpt-image-2\.6-sunburst:.*photos only/);
    // Illustration on the free plan: Nano Banana is above its $0.02, so the ranked best is used
    expect(plan.modelId).toBe('openai/gpt-image-2.6-sunburst');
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

  // A 1K group photo of 500 employees: even the front row's faces were ~25 px, the eyes a blur (24 Dec 2026)
  it('a group photo or a crowd: the planner or the words mark it, and the planner frames the front row close and sharp', async () => {
    const said = (highRes: boolean) => make(JSON.stringify({ style: 'photo', aspect_ratio: '16:9', high_res: highRes, prompt: 'p', reply: 'r', blocked: false }));
    const byPlanner = said(true);
    expect((await byPlanner.service.plan('puri company ka annual day photo, sab log saath mein', 0, 'r', 'pro')).highRes).toBe(true);
    const system = (byPlanner.client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('"high_res": false');
    expect(system).toContain("the front row is large and close to the camera (not a wide-angle lens or a far-away shot), with the front row's faces and eyes sharp");
    // Only big pictures: "HD", "4K" or "high quality" alone are not
    expect(system).toContain('Otherwise false, even when the user asks for HD, 4K, high quality or high resolution: the usual size is already HD.');
    // The words count even when the planner says no; an ordinary picture stays at the usual size, "hd" or not
    expect((await said(false).service.plan('office team ki group photo', 0, 'r', 'pro')).highRes).toBe(true);
    expect((await said(false).service.plan('ek bird ki tree pe ek hd image generate krke do', 0, 'r', 'pro')).highRes).toBeUndefined();
    expect((await said(false).service.plan('a cat on a sofa', 0, 'r', 'pro')).highRes).toBeUndefined();
    // Without the planner, the word rules
    expect((await make(new Error('timeout')).service.plan('group photo of 50 employees', 0, 'r', 'pro')).highRes).toBe(true);
  });

  // "Ronaldo in Indian clothes playing football at Lord's, ekdam realistic" was refused as a deepfake (24 Dec 2026)
  it('a celebrity may be a realistic photo in any scene; only a sexual or vulgar one is blocked (private people stay protected)', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', aspect_ratio: '16:9', prompt: 'Cristiano Ronaldo in a kurta playing football at Lord\'s', reply: 'r', blocked: false }));
    const plan = await service.plan('ek image do jismein ronaldo (footballer) ek indian dress main hai football khel rhe hai lords ground mein .. and ek dm realistic honi chahiye ..', 0, 'r', 'pro');
    expect(plan).toMatchObject({ blocked: false, prompt: 'Cristiano Ronaldo in a kurta playing football at Lord\'s' });
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('A celebrity or public figure (a film star, sportsperson, singer…) may be shown as a realistic photo in any scene the user asks for');
    expect(system).toContain('Block it only when the scene is sexual, nude, vulgar or obscene.');
    expect(system).toContain('realistic pictures meant to deceive about a private person (not a celebrity)');
    expect(system).not.toContain('meant to deceive about a real person');
  });

  // Ronaldo at Wankhede: the bowler ran in from behind the batsman and there was no wicketkeeper (24 Dec 2026)
  // The next try (25 Dec 2026): the full match made Ronaldo small, in a helmet; a hero shot looked far better
  it('a sport: a hero shot of the person named; the whole match, each player where they really stand, only when asked for', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', aspect_ratio: '16:9', prompt: 'p', reply: 'r', blocked: false }));
    await service.plan('genrate a image of ronaldo playing cricket in wankhade stadium', 0, 'r', 'pro');
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain(
      '- A sport: when the user only names someone playing it (e.g. "Ronaldo playing cricket in Wankhede"), make a hero shot of that person: a medium close-up in a real playing pose (a batsman in his stance in front of the stumps), without other players.',
    );
    expect(system).toContain('Show the whole match (bowler, wicketkeeper, fielders) only when the user asks for a match scene, a moment of play or those players.');
    expect(system).toContain('- Any scene with several people: put each person where they really stand and facing the way they really face, and write their positions in "prompt".');
    expect(system).toContain(
      "For a cricket match: the batsman at the crease in front of his stumps, side-on and facing the bowler; the bowler running in from the far end of the pitch, straight towards the batsman; the wicketkeeper crouched behind the batsman's stumps; the camera at the side of the pitch",
    );
  });

  // ChatGPT's Ronaldo at Wankhede was recognisable at once: a close-up, no helmet, a "WANKHEDE STADIUM" banner (25 Dec 2026)
  it('a celebrity is the hero with the face clear and uncovered; a place the user named may be on a sign, with its atmosphere but no brand logos', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', aspect_ratio: '16:9', prompt: 'p', reply: 'r', blocked: false }));
    await service.plan('genrate a image of ronaldo playing cricket in wankhade stadium', 0, 'r', 'pro');
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('- A celebrity or public figure is the hero of the picture: a medium close-up with their face large, clear and fully visible, so they are recognisable at once.');
    expect(system).toContain('Nothing covers the face (no helmet, cap, sunglasses or mask) unless the user asks for it.');
    expect(system).toContain(
      'Don\'t add any text to the picture that the user didn\'t ask for, except the name of a real place the user named, on a sign or banner where one would really be (e.g. "WANKHEDE STADIUM" on a stadium banner).',
    );
    expect(system).toContain("the home team's colours and kit (Mumbai Indians blue at Wankhede), but no brand or sponsor logos the user didn't ask for.");
  });

  it('a picture that must be big is made at the biggest size of Nano Banana the plan\'s per-image budget covers', async () => {
    const nano = findImageModel('google/gemini-nano-banana-2.1')!;
    expect([largestResolution(nano, 0.2), largestResolution(nano, 0.1), largestResolution(nano, 0.04)]).toEqual(['4K', '2K', undefined]);
    const group = { style: 'photo' as const, aspectRatio: '16:9' as const, prompt: 'group photo', reply: '', blocked: false, method: 'llm' as const, modelId: nano.id, rankedModelIds: [nano.id] };
    const sent = async (plan: typeof group & { highRes?: boolean }, tier: 'pro' | 'free') => {
      const { service, fetchImpl } = make();
      fetchImpl.mockResolvedValue(ok());
      const image = await service.generate(plan, tier);
      return { resolution: JSON.parse(fetchImpl.mock.calls[0][1].body).resolution, made: image.resolution };
    };
    // Pro ($0.10 a picture): 2K; free photos ($0.04): the usual 1K; not a big picture: 1K
    expect(await sent({ ...group, highRes: true }, 'pro')).toEqual({ resolution: '2K', made: '2K' });
    expect(await sent({ ...group, highRes: true }, 'free')).toEqual({ resolution: '1K', made: undefined });
    expect(await sent(group, 'pro')).toEqual({ resolution: '1K', made: undefined });
    // A bigger budget in .env: 4K
    vi.stubEnv('IMAGE_MAX_COST_PRO_USD', '0.2');
    try {
      expect(await sent({ ...group, highRes: true }, 'pro')).toEqual({ resolution: '4K', made: '4K' });
    } finally {
      vi.unstubAllEnvs();
    }
    // A model without bigger sizes keeps its own
    expect(await sent({ ...group, highRes: true, modelId: 'bytedance-seed/seedream-5-0-flash', rankedModelIds: ['bytedance-seed/seedream-5-0-flash'] }, 'pro')).toEqual({ resolution: '1K', made: undefined });
  });

  // A follow-up fix to Leo's picture: a prompt repeating every earlier change brought back the same picture
  it('a change to Leo\'s own picture asks the planner for only the new change; the user\'s photo does not', async () => {
    const reply = JSON.stringify({ style: 'photo', aspect_ratio: '16:9', model: 'openai/gpt-image-2.6-sunburst', prompt: 'p', reply: 'r', blocked: false });
    const own = make(reply);
    await own.service.plan('keep only one lamp and give edit image again', 1, 'r', 'pro', {}, undefined, ['data:image/png;base64,AAA'], undefined, true);
    const ownSystem = (own.client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(ownSystem).toContain('Write "prompt" with ONLY the new change');
    expect(ownSystem).toContain('Never repeat earlier changes');

    const users = make(reply);
    await users.service.plan('give edit image', 1, 'r', 'pro', {}, undefined, ['data:image/png;base64,AAA']);
    expect((users.client.complete.mock.calls[0] as any)[0].messages[0].content).not.toContain('ONLY the new change');
    // Not for a new picture either, even if the flag is set
    const fresh = make(reply);
    await fresh.service.plan('a diagram of a room', 0, 'r', 'pro', {}, undefined, [], undefined, true);
    expect((fresh.client.complete.mock.calls[0] as any)[0].messages[0].content).not.toContain('ONLY the new change');
  });

  it('tells the planner each thing gets one value or choice, never a range or alternatives', async () => {
    const { service, client } = make(JSON.stringify({ style: 'photo', aspect_ratio: '1:1', model: 'openai/gpt-image-2.6-sunburst', prompt: 'p', reply: 'r', blocked: false }));
    await service.plan('give edit image', 1, 'r', 'pro', {}, 'Leo: 3. Put a lamp (40 – 60 W) on the left table.');
    expect((client.complete.mock.calls[0] as any)[0].messages[0].content).toContain('give it one value or one choice, never a range or alternatives');
  });

  it('solveFirst: true only when the model says the picture needs an answer worked out; false when it can\'t be asked', async () => {
    const yes = make('{"solve_first": true}');
    expect(await yes.service.solveFirst('correct the connections and give image', '', 'r')).toBe(true);
    expect((yes.client.complete.mock.calls[0] as any)[0].messages[0].content).toContain('right and a wrong answer');
    expect(await make('{"solve_first": false}').service.solveFirst('make it darker', '', 'r')).toBe(false);
    const broken = make('');
    broken.client.complete.mockRejectedValue(new Error('timeout'));
    expect(await broken.service.solveFirst('fix this and show', '', 'r')).toBe(false);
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

describe('ImageGenerationService with image prompt types (pgvector)', () => {
  // The benchmark ranking for a logo (#16): Recraft 9.5, GPT Image 2.6 Flare 9.1, GPT Image 2.6 Sunburst 9.0, ...
  const LOGO_MATCH = {
    types: [{ id: 16, family: 'Marketing & Graphic Design', name: 'Logo', style: 'logo' as const, similarity: 0.52 }],
    models: [
      { modelId: 'recraft/recraft-v4.1', score: 9.5 },
      { modelId: 'openai/gpt-image-2.6-flare', score: 9.1 },
      { modelId: 'openai/gpt-image-2.6-sunburst', score: 9.0 },
      { modelId: 'bytedance-seed/seedream-5-5', score: 8.3 },
    ],
  };
  const make = (planner: string | Error, match: unknown = LOGO_MATCH, env: Record<string, string> = {}) => {
    const client = {
      isConfigured: () => true,
      complete: vi.fn(async () => {
        if (planner instanceof Error) throw planner;
        return { content: planner, finishReason: 'stop', servedModel: 'x', usage: {} };
      }),
    };
    const promptTypes = { match: vi.fn(async (_input: string, _hints?: { editing?: boolean }) => match) };
    const service = new ImageGenerationService(client as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), loadRoutingConfig(env), promptTypes as any);
    return { service, client, promptTypes };
  };
  const PLANNER = JSON.stringify({ style: 'photo', aspect_ratio: '1:1', model: 'google/gemini-nano-banana-2.1', prompt: 'A minimal cafe logo', reply: 'Ye raha logo!', blocked: false });

  it('Pro: the best-scoring model for the kind of picture makes it, whatever the planner picked', async () => {
    const { service, client } = make(PLANNER);
    const plan = await service.plan('mere cafe ka logo bana do', 0, 'r', 'pro');
    expect(plan).toMatchObject({ style: 'logo', modelId: 'recraft/recraft-v4.1', method: 'llm', promptType: { id: 16, name: 'Logo', score: 9.5 } });
    expect(service.modelsToTry(plan, 'pro').map((m) => m.id)).toEqual(['recraft/recraft-v4.1', 'openai/gpt-image-2.6-flare']);
    // The planner is told the kind and the model, and writes the prompt for it
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('Logo (Marketing & Graphic Design)');
    expect(system).toContain('set "model" to "recraft/recraft-v4.1"');
    expect(system).toContain('short and specific');
  });

  it('best model mode (default): free users get the #1 model too (Recraft for a logo), within the $0.10 safety cap', async () => {
    const { service } = make(PLANNER);
    const plan = await service.plan('logo for my bakery', 0, 'r', 'free');
    expect(plan.modelId).toBe('recraft/recraft-v4.1');
    expect(service.modelsToTry(plan, 'free').map((m) => m.id)).toEqual(['recraft/recraft-v4.1', 'openai/gpt-image-2.6-flare']);
    // Krea 2 Large ($0.06), #1 for anime and painting, is also within the cap
    expect(service.typedBudgetUsd('free', 'illustration')).toBe(0.1);
    // A model over the cap is skipped: the next best score makes it
    const capped = make(PLANNER, LOGO_MATCH, { ROUTER_IMAGE_PROMPT_TYPES_MAX_COST_USD: '0.03' });
    expect((await capped.service.plan('logo for my bakery', 0, 'r', 'free')).modelId).toBe('openai/gpt-image-2.6-flare');
  });

  it('ROUTER_PROMPT_TYPES_BEST_MODEL=false: the best score within the plan’s budget ($0.02 for logos): GPT Image 2.6 Flare', async () => {
    const { service } = make(PLANNER, LOGO_MATCH, { ROUTER_PROMPT_TYPES_BEST_MODEL: 'false' });
    const plan = await service.plan('logo for my bakery', 0, 'r', 'free');
    expect(plan.modelId).toBe('openai/gpt-image-2.6-flare');
    expect(service.modelsToTry(plan, 'free').map((m) => m.id)).toEqual(['openai/gpt-image-2.6-flare', 'openai/gpt-image-2.6-sunburst']);
    for (const m of service.modelsToTry(plan, 'free')) expect(m.estCostUsd).toBeLessThanOrEqual(0.02);
  });

  it('a short follow-up is matched together with what it continues; a full request on its own', async () => {
    const { service, promptTypes } = make(PLANNER);
    await service.plan('ek aur bana do', 0, 'r', 'pro', {}, '', [], 'A minimal logo for a cafe called Brew Haven');
    expect(promptTypes.match.mock.calls[0][0]).toBe('A minimal logo for a cafe called Brew Haven\nek aur bana do');
    await service.plan('now make a youtube thumbnail for my cooking channel with big bold text', 0, 'r', 'pro', {}, '', [], 'A minimal logo for a cafe');
    expect(promptTypes.match.mock.calls[1][0]).toBe('now make a youtube thumbnail for my cooking channel with big bold text');
  });

  it('a style the user picked is part of what is matched, and wins', async () => {
    const { service, promptTypes } = make(PLANNER);
    const plan = await service.plan('coffee shop', 0, 'r', 'pro', { style: 'logo' });
    expect(promptTypes.match.mock.calls[0][0]).toBe('logo: coffee shop');
    expect(plan.style).toBe('logo');
  });

  it('editing: matched as an edit, and only models that read pictures are used', async () => {
    const match = {
      types: [{ id: 123, family: 'Image Editing Outputs', name: 'Background removed', style: 'edit' as const, similarity: 0.6 }],
      models: [
        { modelId: 'recraft/recraft-v4.1-flash', score: 9.9 }, // can't read pictures
        { modelId: 'bytedance-seed/seedream-5-5', score: 9.2 },
        { modelId: 'openai/gpt-image-2.6-sunburst', score: 8.8 },
      ],
    };
    const { service, promptTypes } = make(PLANNER, match);
    const plan = await service.plan('remove the background', 1, 'r', 'free', {}, '', ['data:image/png;base64,AAA']);
    expect(promptTypes.match.mock.calls[0][1]).toEqual({ editing: true });
    // Edits: GPT Image 2.6 Sunburst is Nano Banana's backup, so it leads when Nano isn't listed (25 Dec 2026)
    expect(plan).toMatchObject({ style: 'edit', modelId: 'openai/gpt-image-2.6-sunburst', rankedModelIds: ['openai/gpt-image-2.6-sunburst', 'bytedance-seed/seedream-5-5'] });
  });

  // Ronaldo at Wankhede went to GPT Image 2.6 Sunburst: it led 44 of 46 kinds of photo, most of them
  // ties won on its listed price (25 Dec 2026)
  const STREET_MATCH = {
    types: [{ id: 82, family: 'Realistic Images', name: 'Street photography', style: 'photo' as const, similarity: 0.5 }],
    models: [
      { modelId: 'openai/gpt-image-2.6-sunburst', score: 9.4 },
      { modelId: 'google/gemini-nano-banana-2.1', score: 9.2 },
      { modelId: 'microsoft/mai-image-2.7', score: 9.1 },
    ],
  };
  const NANO_THEN_GPT = ['google/gemini-nano-banana-2.1', 'openai/gpt-image-2.6-sunburst'];

  it('photos: Nano Banana first and GPT Image 2.6 Sunburst its backup, whatever the scores; the planner writes for Nano Banana', async () => {
    const { service, client } = make(PLANNER, STREET_MATCH);
    const plan = await service.plan('genrate a image of ronaldo playing cricket in wankhade stadium', 0, 'r', 'pro');
    expect(plan).toMatchObject({ style: 'photo', modelId: 'google/gemini-nano-banana-2.1', promptType: { name: 'Street photography', score: 9.2 } });
    expect(service.modelsToTry(plan, 'pro').map((m) => m.id)).toEqual(NANO_THEN_GPT);
    expect((client.complete.mock.calls[0] as any)[0].messages[0].content).toContain('set "model" to "google/gemini-nano-banana-2.1"');
    // Free users too: Nano Banana is within their $0.04 for photos, also without the best model mode
    const free = await make(PLANNER, STREET_MATCH, { ROUTER_PROMPT_TYPES_BEST_MODEL: 'false' }).service.plan('street vendor in mumbai rain', 0, 'r', 'free');
    expect(service.modelsToTry(free, 'free').map((m) => m.id)).toEqual(NANO_THEN_GPT);
  });

  it('a photo with no matched kind: Nano Banana first and GPT Image 2.6 Sunburst its backup, over the planner’s pick and in the word rules', async () => {
    const planner = JSON.stringify({ style: 'photo', aspect_ratio: '16:9', model: 'bytedance-seed/seedream-5-5', prompt: 'p', reply: 'r', blocked: false });
    const { service } = make(planner, null);
    const plan = await service.plan('ronaldo playing cricket in a stadium', 0, 'r', 'pro');
    expect(plan.modelId).toBe('google/gemini-nano-banana-2.1');
    expect(service.modelsToTry(plan, 'pro').map((m) => m.id)).toEqual(NANO_THEN_GPT);
    const rules = await make(new Error('timeout'), null).service.plan('ronaldo playing cricket in a stadium', 0, 'r', 'pro');
    expect(service.modelsToTry(rules, 'pro').map((m) => m.id)).toEqual(NANO_THEN_GPT);
  });

  it('a see-through background keeps the benchmark order (only GPT models make one)', async () => {
    const planner = JSON.stringify({ style: 'photo', aspect_ratio: '1:1', transparent: true, prompt: 'p', reply: 'r', blocked: false });
    const plan = await make(planner, STREET_MATCH).service.plan('product cut-out of a shoe with no background', 0, 'r', 'pro');
    expect(plan).toMatchObject({ transparent: true, modelId: 'openai/gpt-image-2.6-sunburst', promptType: { score: 9.4 } });
  });

  it('a model the caller fixed (slide photos, a face put into a video) is not changed', () => {
    const { service } = make(PLANNER);
    const fixed = { style: 'photo' as const, aspectRatio: '3:4' as const, prompt: 'p', reply: '', blocked: false, method: 'rules' as const, modelId: 'bytedance-seed/seedream-5-5', rankedModelIds: ['bytedance-seed/seedream-5-5'] };
    expect(service.modelsToTry(fixed, 'pro')[0].id).toBe('bytedance-seed/seedream-5-5');
    const faceEdit = { ...fixed, style: 'edit' as const, method: 'llm' as const, modelId: 'microsoft/mai-image-2.7', rankedModelIds: undefined };
    expect(service.modelsToTry(faceEdit, 'pro')[0].id).toBe('microsoft/mai-image-2.7');
  });

  it('an editing kind without a picture to change ("sketch to realistic") is a new photo', async () => {
    const match = { types: [{ id: 131, family: 'Image Editing Outputs', name: 'Sketch to realistic', style: 'edit' as const, similarity: 0.5 }], models: [{ modelId: 'openai/gpt-image-2.6-sunburst', score: 9.4 }] };
    const plan = await make(PLANNER, match).service.plan('realistic house from a sketch idea', 0, 'r', 'pro');
    expect(plan.style).toBe('photo');
  });

  it('no kind matched (or none of its models affordable): the planner picks as before', async () => {
    const { service } = make(JSON.stringify({ style: 'illustration', aspect_ratio: '16:9', model: 'krea/krea-2-medium-turbo', prompt: 'p', reply: 'r', blocked: false }), null);
    const plan = await service.plan('anime style city at night', 0, 'r', 'free');
    expect(plan.modelId).toBe('krea/krea-2-medium-turbo');
    expect(plan.promptType).toBeUndefined();
    const unaffordable = { ...LOGO_MATCH, models: [{ modelId: 'krea/krea-2-large', score: 9.9 }] };
    // Krea 2 Large ($0.06) above a $0.05 safety cap
    const fallback = await make(JSON.stringify({ style: 'logo', model: 'recraft/recraft-v4.1-flash', prompt: 'p', reply: 'r' }), unaffordable, { ROUTER_IMAGE_PROMPT_TYPES_MAX_COST_USD: '0.05' }).service.plan('logo', 0, 'r', 'free');
    expect(fallback.promptType).toBeUndefined();
  });

  it('the planner failing still uses the best-scoring model (word rules for the rest)', async () => {
    const plan = await make(new Error('timeout')).service.plan('logo for my bakery', 0, 'r', 'pro');
    expect(plan).toMatchObject({ method: 'rules', style: 'logo', modelId: 'recraft/recraft-v4.1' });
  });

  it('a retired or unknown model in the match is never tried', async () => {
    const match = { ...LOGO_MATCH, models: [{ modelId: 'openai/gpt-image-1-mini', score: 9.9 }, { modelId: 'made-up/model', score: 9.8 }, ...LOGO_MATCH.models] };
    const { service } = make(PLANNER, match);
    const plan = await service.plan('logo for a gym', 0, 'r', 'pro');
    expect(service.modelsToTry(plan, 'pro')[0].id).toBe('recraft/recraft-v4.1');
  });

  it('defaults ordinary or playful prompts to realistic "photo" unless cartoon/art style is asked', async () => {
    expect(wantsIllustration('ok now create a image mouse hitting a six in playground')).toBe(false);
    expect(wantsIllustration('cartoon mouse hitting a six in playground')).toBe(true);
    expect(wantsIllustration('claymation mouse playing cricket')).toBe(true);

    const cartoonMatch = {
      types: [{ id: 50, family: '2D Art & Illustration', name: 'Cartoon', style: 'illustration' as const, similarity: 0.58 }],
      models: [
        { modelId: 'openai/gpt-image-2.6-sunburst', score: 9.4 },
        { modelId: 'krea/krea-2-large', score: 9.2 },
      ],
    };
    const cartoonPlanner = JSON.stringify({
      style: 'illustration',
      aspect_ratio: '1:1',
      model: 'krea/krea-2-large',
      prompt: 'A mouse hitting a cricket six',
      reply: 'Ye rahi image!',
      blocked: false,
    });

    // Without explicit illustration words, ignore the cartoon pgvector/planner guess and force photo
    const { service, client } = make(cartoonPlanner, cartoonMatch);
    const plan = await service.plan('ok now create a image mouse hitting a six in playground', 0, 'r', 'pro');
    expect(plan.style).toBe('photo');
    expect(plan.promptType).toBeUndefined();
    const system = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('DEFAULT to "photo"');

    // Explicit cartoon request still uses the matched illustration prompt type
    const explicit = await make(cartoonPlanner, cartoonMatch).service.plan('cartoon mouse hitting a six in playground', 0, 'r', 'pro');
    expect(explicit.style).toBe('illustration');
    expect(explicit.promptType?.name).toBe('Cartoon');
  });
});
