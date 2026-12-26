import { describe, expect, it, vi } from 'vitest';
import { guessVideoAspect, guessVideoSeconds, isVideoRequest, replyWithoutLength, wantsSound } from './video-intent.js';
import { affordableVideoModels, clipSeconds, closestDuration, closestVideoAspect, VIDEO_MODELS } from './video-models.js';
import { VideoBlockedError, VideoFailedError, VideoGenerationService, type VideoPlan } from './video-generation.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { byteRange } from '../uploads/uploads.controller.js';
import { stripPlannerMeta } from '../images/image-intent.js';

describe('isVideoRequest', () => {
  it.each([
    'make a video of a kitten chasing a ball',
    'generate a 10 second clip of rain in Mumbai',
    'ek reel bana do chai aur baarish wali',
    'cat ka video banao',
    'video generate krke do bhai',
    'animate this photo',
    'video of a sunset at Goa beach',
    'एक बिल्ली का वीडियो बनाओ',
  ])('makes a video: %s', (q) => expect(isVideoRequest(q)).toBe(true));

  it.each([
    'how to edit a video on my phone',
    'summarize this youtube video',
    'write a script for my YouTube video',
    'best video editing app for android',
    'can you make videos?',
    'can create a video',
    'can make video',
    'hey hii i want to know can u generate a video',
    'can you make a video for me',
    'mujhe janna hai kya tum video bana sakte ho',
    'video bana sakte ho',
    'kya video ban sakti hai',
    'make an image of a cat',
    'what is a reel?',
  ])('does not: %s', (q) => expect(isVideoRequest(q)).toBe(false));
});

describe('word rules for a clip', () => {
  it('guesses the shape, the length and whether sound is wanted', () => {
    expect(guessVideoAspect('ek instagram reel bana do')).toBe('9:16');
    expect(guessVideoAspect('a square clip for my post')).toBe('1:1');
    expect(guessVideoAspect('a video of the ocean')).toBe('16:9');
    expect(guessVideoSeconds('make a 10 second video')).toBe(10);
    expect(guessVideoSeconds('8 sec ka video')).toBe(8);
    expect(guessVideoSeconds('a video of a cat')).toBeUndefined();
    expect(guessVideoSeconds('Create a video of 10 second')).toBe(10);
    expect(guessVideoSeconds('das second ka video bana do')).toBe(10);
    expect(guessVideoSeconds('a ten-second clip of rain')).toBe(10);
    expect(guessVideoSeconds('7s video')).toBe(7);
    expect(guessVideoSeconds('10 सेकंड का वीडियो बनाओ')).toBe(10);
    expect(guessVideoSeconds('ek video bana do')).toBeUndefined();
    expect(wantsSound('a man saying "hello friends"')).toBe(true);
    expect(wantsSound('music ke saath video')).toBe(true);
    expect(wantsSound('a silent sunset')).toBe(false);
  });
});

describe('video models and budgets', () => {
  it('a free plan can afford the cheap models only; Pro all of them', () => {
    const free = affordableVideoModels('free', 5).map((m) => m.id);
    expect(free).toContain(VIDEO_MODELS.grokLite.id);
    expect(free).toContain(VIDEO_MODELS.veoLite.id);
    expect(free).not.toContain(VIDEO_MODELS.seedanceMini.id);
    expect(affordableVideoModels('pro', 5)).toHaveLength(Object.keys(VIDEO_MODELS).length);
    expect(affordableVideoModels('guest', 5)).toEqual([]);
  });

  it('picks the closest length and shape a model supports', () => {
    expect(closestDuration(VIDEO_MODELS.veoLite, 5, 5)).toBe(4);
    expect(closestDuration(VIDEO_MODELS.veoLite, 10, 10)).toBe(8);
    expect(closestDuration(VIDEO_MODELS.grokLite, 10, 5)).toBe(5);
    expect(closestVideoAspect(VIDEO_MODELS.veoLite, '1:1')).toBe('16:9');
  });

  // Dec 2026: "5 sec ki video" on Veo (4, 6 or 8 s) came out 4 s even on Pro, where 6 s fits
  it('a length the user wrote rounds up when two lengths are equally close; the default length stays the cheaper one', () => {
    expect(closestDuration(VIDEO_MODELS.veoLite, 5, 10, true)).toBe(6);
    expect(closestDuration(VIDEO_MODELS.veoLite, 7, 10, true)).toBe(8);
    expect(closestDuration(VIDEO_MODELS.veoLite, 5, 10)).toBe(4);
    // Free: 5 s at most, so 4 s is the only Veo length that fits
    expect(closestDuration(VIDEO_MODELS.veoLite, 5, 5, true)).toBe(4);
    expect(clipSeconds(VIDEO_MODELS.veoLite, { seconds: 5, askedSeconds: 5 }, 'pro')).toBe(6);
    expect(clipSeconds(VIDEO_MODELS.veoLite, { seconds: 5 }, 'pro')).toBe(4);
    expect(clipSeconds(VIDEO_MODELS.grokLite, { seconds: 5, askedSeconds: 5 }, 'free')).toBe(5);
    expect(closestVideoAspect(VIDEO_MODELS.grokLite, '1:1')).toBe('1:1');
  });
});

describe('VideoGenerationService', () => {
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
  const plan: VideoPlan = { aspectRatio: '9:16', seconds: 5, audio: false, prompt: 'a kitten', reply: 'ok', blocked: false, method: 'llm', modelId: VIDEO_MODELS.grokLite.id };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const make = (fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) => {
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, settings, loadRoutingConfig({}));
    svc.fetchImpl = fetchImpl as any;
    svc.pollIntervalMs = 1;
    return svc;
  };

  it('submits the job, polls until it is done and downloads the clip', async () => {
    const calls: { url: string; body?: any }[] = [];
    let polls = 0;
    const svc = make(async (url, init) => {
      calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/videos')) return json({ id: 'job1', status: 'pending' }, 202);
      if (url.endsWith('/videos/job1')) return json(++polls < 2 ? { status: 'in_progress' } : { status: 'completed', usage: { cost: 0.15 } });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } });
    });
    const video = await svc.generate(plan, 'free', 'data:image/png;base64,AAA');
    expect(video).toMatchObject({ mediaType: 'video/mp4', costUsd: 0.15, seconds: 5, fallbackCount: 0 });
    expect(video.data.length).toBe(3);
    expect(calls[0].body).toMatchObject({ model: VIDEO_MODELS.grokLite.id, duration: 5, aspect_ratio: '9:16', resolution: '720p' });
    expect(calls[0].body.frame_images[0]).toMatchObject({ frame_type: 'first_frame', image_url: { url: 'data:image/png;base64,AAA' } });
  });

  it('tries the backup model when the first one fails', async () => {
    const svc = make(async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url.endsWith('/videos')) return body.model === VIDEO_MODELS.grokLite.id ? json({ error: { message: 'overloaded' } }, 503) : json({ id: 'job2' }, 202);
      if (url.endsWith('/videos/job2')) return json({ status: 'completed' });
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } });
    });
    const video = await svc.generate(plan, 'free');
    expect(video.model.id).toBe(VIDEO_MODELS.veoLite.id);
    expect(video.fallbackCount).toBe(1);
  });

  it('a content-policy refusal is not retried on another model', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/videos')) return json({ id: 'job3' }, 202);
      return json({ status: 'failed', error: 'Content policy violation' });
    });
    await expect(make(fetchImpl).generate(plan, 'free')).rejects.toBeInstanceOf(VideoBlockedError);
    expect(fetchImpl.mock.calls.filter(([u]) => u.endsWith('/videos'))).toHaveLength(1);
  });

  it('a used-up key (403 "Key limit exceeded") stops at once and keeps the reason for the log', async () => {
    const fetchImpl = vi.fn(async () => json({ error: { message: 'Key limit exceeded (total limit). $5.18 of $5.00 used' } }, 403));
    const err = await make(fetchImpl).generate(plan, 'pro').catch((e) => e);
    expect(err).toBeInstanceOf(VideoFailedError);
    expect(err.billing).toBe(true);
    expect(err.detail).toContain('Key limit exceeded');
    expect(err.message).not.toContain('Key limit');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('when every model fails, the last provider reason is kept for the log', async () => {
    const err = await make(async () => json({ error: { message: 'overloaded' } }, 503)).generate(plan, 'free').catch((e) => e);
    expect(err).toBeInstanceOf(VideoFailedError);
    expect(err.detail).toBe('overloaded');
    expect(err.message).toBe('Could not create the video right now. Please try again.');
  });

  it('a model that can make the exact length asked for goes first (Veo makes only 4, 6 or 8 s)', () => {
    const svc = make(async () => json({}));
    for (const seconds of [5, 7, 10]) {
      const [first] = svc.modelsToTry({ ...plan, seconds, modelId: VIDEO_MODELS.veoLite.id }, 'pro');
      expect(first.durations, `${seconds}s`).toContain(seconds);
    }
    // A free plan stays at 5 seconds at most
    expect(closestDuration(svc.modelsToTry({ ...plan, seconds: 10 }, 'free')[0], 10, 5)).toBe(5);
  });

  it('with sound wanted, models that make sound are tried: Grok first (it makes sound too), Veo as the backup', () => {
    const svc = make(async () => json({}));
    expect(svc.modelsToTry({ ...plan, audio: true, modelId: undefined }, 'free').map((m) => m.id)).toEqual([VIDEO_MODELS.grokLite.id, VIDEO_MODELS.veoLite.id]);
  });

  it('Grok is asked for sound with generate_audio when the clip has sound', async () => {
    const bodies: any[] = [];
    const svc = make(async (url, init) => {
      if (url.endsWith('/videos')) {
        bodies.push(JSON.parse(String(init?.body)));
        return json({ id: 'g' }, 202);
      }
      if (url.endsWith('/videos/g')) return json({ status: 'completed', usage: { cost: 0.3 } });
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } });
    });
    await svc.generate({ ...plan, audio: true, seconds: 10, modelId: undefined }, 'pro');
    expect(bodies[0]).toMatchObject({ model: VIDEO_MODELS.grokLite.id, duration: 10, generate_audio: true });
  });
});

describe('byteRange (video playback)', () => {
  it('reads the part of the file a player asks for', () => {
    expect(byteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(byteRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(byteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(byteRange('bytes=0-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(byteRange('bytes=2000-', 1000)).toBe('invalid');
    expect(byteRange(undefined, 1000)).toBeUndefined();
  });
});

describe('questions about what Leo can do never make a video', () => {
  it.each(['can u generate gif tell me yes or no', 'can you make videos', 'can u make a gif? yes or no', 'can you create a video, one word'])('%s', (text) => {
    expect(isVideoRequest(text)).toBe(false);
  });
  it.each(['make a gif of a dancing cat', 'can you make a video of a dog surfing', 'ek reel bana do'])('still a request: %s', (text) => {
    expect(isVideoRequest(text)).toBe(true);
  });
});

describe('video requests without a subject, and lengths from the chat', () => {
  it('spots "video banao" with nothing about what it shows', async () => {
    const { lacksVideoSubject } = await import('./video-intent.js');
    expect(lacksVideoSubject('Video banao')).toBe(true);
    expect(lacksVideoSubject('make a video')).toBe(true);
    expect(lacksVideoSubject('Create a video of 10 second')).toBe(true);
    expect(lacksVideoSubject('cat ka video banao')).toBe(false);
    expect(lacksVideoSubject('make a video of a tiger')).toBe(false);
  });

  it('takes the length the user gave earlier in the chat, newest first', async () => {
    const { secondsFromContext } = await import('./video-intent.js');
    expect(secondsFromContext('User: 10 second ka Diwali video banao\nLeo: Ye raha aapka video!')).toBe(10);
    expect(secondsFromContext('User: 5 sec ka\nUser: ab 8 second ka')).toBe(8);
    expect(secondsFromContext('Leo: a 10 second video')).toBeUndefined();
    expect(secondsFromContext(undefined)).toBeUndefined();
  });
});

describe('VideoGenerationService.plan', () => {
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
  const planner = (answer: object) => {
    const complete = vi.fn(async () => ({ content: JSON.stringify(answer) }));
    return { svc: new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({})), complete };
  };

  it('asks what to show for "video banao" with no chat, without calling the planner', async () => {
    const { svc, complete } = planner({});
    const plan = await svc.plan('Video banao', false, 'r', 'pro');
    expect(plan.ask).toBe(true);
    expect(plan.reply).toMatch(/kya dikhana hai/);
    expect(complete).not.toHaveBeenCalled();
  });

  it('keeps the length said earlier in the chat and notes a length over the limit', async () => {
    const { svc } = planner({ seconds: 5, prompt: 'fireworks', reply: 'Ye raha aapka video!' });
    const followUp = await svc.plan('isme fireworks bhi daalo', false, 'r', 'pro', {}, 'User: 10 second ka Diwali video banao\nLeo: Ye raha aapka video!');
    expect(followUp.seconds).toBe(10);
    const long = await svc.plan('20 second ka video banao tiger ka', false, 'r', 'pro');
    expect(long.seconds).toBe(10);
    expect(long.askedSeconds).toBe(20);
  });

  it('passes on what a single clip cannot do, and the planner may ask when nothing says what to show', async () => {
    const { svc } = planner({ prompt: 'club', reply: 'Ye raha aapka video!', note: 'Asli Bollywood gaana nahi laga sakte.' });
    expect((await svc.plan('club video with Gafur songs', false, 'r', 'pro')).note).toMatch(/gaana/);
    const asks = planner({ prompt: '', reply: 'Kis cheez ka video?', ask: true });
    expect((await asks.svc.plan('ek video aur', false, 'r', 'pro', {}, 'User: hi\nLeo: hello')).ask).toBe(true);
  });

  // A real reply sent to a user on 23 Nov 2026: the planner's own notes were shown after the reply
  const SKETCH_REQUEST = 'Is photo se 10 second ki invitation video bana de, pencil sketching se Ram ji bante hue dikhne chahiye';
  const LEAKED = 'The user requested a 10-second video. The prompt describes the elements of the invitation card coming to life through a sketching and drawing animation.';

  it('never shows the planner talking about "the user" or "the prompt", in the reply or the note', async () => {
    const { svc } = planner({ prompt: 'p', reply: `Ye raha aapka 10 second ka invitation video! ${LEAKED}`, note: LEAKED });
    const plan = await svc.plan(SKETCH_REQUEST, true, 'r', 'pro');
    expect(plan.reply).toBe('Ye raha aapka invitation video!');
    expect(plan.note).toBeUndefined();
  });

  it('drops an English note for a Hinglish request, keeps a Hinglish one, and keeps an English one for English', async () => {
    const english = planner({ prompt: 'p', reply: 'Ye raha aapka video!', note: 'Real songs cannot be used, so generic music was added.' });
    expect((await english.svc.plan('ek club video bana do gaane ke saath', false, 'r', 'pro')).note).toBeUndefined();
    const hinglish = planner({ prompt: 'p', reply: 'Ye raha aapka video!', note: 'Photo se video shuru hoti hai, isliye sketch se banta hua effect nahi aa sakta; humne photo ko halki motion di hai.' });
    expect((await hinglish.svc.plan(SKETCH_REQUEST, true, 'r', 'pro')).note).toMatch(/sketch se banta hua effect nahi/);
    const en = planner({ prompt: 'p', reply: "Here's your video!", note: 'Real songs cannot be used, so generic music was added.' });
    expect((await en.svc.plan('a club video with a famous song', false, 'r', 'pro')).note).toMatch(/generic music/);
  });

  // 26 Dec 2026: the planner blocked a celebrity clip and still wrote "Ye raha aapka … video!", with no video
  it('a clip the planner blocks always gets the fixed refusal, never its "here\'s your video"', async () => {
    const hinglish = planner({ prompt: '', reply: 'Ye raha aapka Salman Khan ka TSK Meerut speech wala video!', blocked: true });
    const plan = await hinglish.svc.plan('ek video generate krke do 4 sec ki jismein yehi scenario ho', false, 'r', 'pro');
    expect(plan.blocked).toBe(true);
    expect(plan.reply).toMatch(/^Ye video nahi ban paaya/);
    const english = planner({ prompt: '', reply: "Here's your video!", blocked: true });
    expect((await english.svc.plan('make a video of this scene', false, 'r', 'pro')).reply).toMatch(/^I couldn't create that video/);
  });

  it('tells the planner to keep prompts focused, explain a sketch reveal, and pick quality for detailed requests', async () => {
    const { svc, complete } = planner({ prompt: 'p', reply: 'Ye raha aapka video!' });
    await svc.plan(SKETCH_REQUEST, true, 'r', 'pro');
    const system = (complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(system).toContain('video models get confused by crowded prompts');
    expect(system).toContain('drawn, sketched or built up piece by piece');
    expect(system).toContain('choose the best quality in the list for what it needs, not the cheapest');
    expect(system).toContain('never about "the user"');
  });
});

describe('the reply never states a length (11 Dec 2026, prod: "Here\'s your 10-second video" over a 4 second clip)', () => {
  const FALLBACK = "Here's your video!";
  it('removes the length and keeps the rest of the sentence', () => {
    expect(replyWithoutLength("Here's your 10-second video of two people taking coffee!", FALLBACK)).toBe("Here's your video of two people taking coffee!");
    expect(replyWithoutLength('Ye raha aapka 10 second ka coffee video!', FALLBACK)).toBe('Ye raha aapka coffee video!');
    expect(replyWithoutLength('Ye raha aapka das sec wala video!', FALLBACK)).toBe('Ye raha aapka video!');
    expect(replyWithoutLength('यह रहा आपका 10 सेकंड का वीडियो!', FALLBACK)).toBe('यह रहा आपका वीडियो!');
    expect(replyWithoutLength("Here's your video, 10 seconds long!", FALLBACK)).toBe("Here's your video!");
    expect(replyWithoutLength("Here's your video (8 seconds) of the sunset!", FALLBACK)).toBe("Here's your video of the sunset!");
    expect(replyWithoutLength('Ten-second clip of the beach, coming right up!', FALLBACK)).toBe('Clip of the beach, coming right up!');
    expect(replyWithoutLength("Here's your 1-minute travel video!", FALLBACK)).toBe("Here's your travel video!");
  });

  it('fixes "a" / "an" after the length goes', () => {
    expect(replyWithoutLength("Here's an 8-second video of the cat!", FALLBACK)).toBe("Here's a video of the cat!");
    expect(replyWithoutLength("Here's a 10-second animated clip!", FALLBACK)).toBe("Here's an animated clip!");
  });

  it('leaves a reply without a length as it is', () => {
    for (const reply of ["Here's your 80s disco party video!", "Here's your second video of the kitten!", 'Ye raha aapka 2 sisters wala video!', 'यह रहा आपका वीडियो।']) {
      expect(replyWithoutLength(reply, FALLBACK)).toBe(reply);
    }
  });

  it('gives the plain reply when a length is still mentioned some other way', () => {
    expect(replyWithoutLength("Here's a few seconds of rain falling!", FALLBACK)).toBe(FALLBACK);
    expect(replyWithoutLength('10 seconds!', FALLBACK)).toBe(FALLBACK);
  });

  it("the planner is told not to name a length, and a length it names anyway doesn't reach the user", async () => {
    const complete = vi.fn(async () => ({ content: JSON.stringify({ prompt: 'p', reply: "Here's your 10-second video of two people taking coffee!" }) }));
    const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' }, loadRoutingConfig({}));
    const plan = await svc.plan('create a video 10 sec of 2 people taking coffee and put the coffee cup on the table', false, 'r', 'free');
    expect(plan.reply).toBe("Here's your video of two people taking coffee!");
    expect(plan.askedSeconds).toBe(10);
    expect((complete.mock.calls[0] as any)[0].messages[0].content).toContain('never the length');
  });
});

describe('stripPlannerMeta', () => {
  it('removes only sentences about the user or the prompt', () => {
    expect(stripPlannerMeta('Ye raha aapka video! The user wants 10 seconds. Enjoy!')).toBe('Ye raha aapka video! Enjoy!');
    expect(stripPlannerMeta("Here's your watercolour red panda!")).toBe("Here's your watercolour red panda!");
    expect(stripPlannerMeta('यह रहा आपका वीडियो। The prompt describes a temple.')).toBe('यह रहा आपका वीडियो।');
    expect(stripPlannerMeta('The user requested a video.')).toBe('');
  });
});

describe('length notes', () => {
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
  const svc = new VideoGenerationService({ isConfigured: () => true, complete: async () => ({ content: '{"prompt":"x","reply":"ok"}' }) } as any, settings, loadRoutingConfig({}));

  it('a GIF never gets a length note; a video remembers the length written in the message', async () => {
    expect((await svc.plan('10 second ka gif banao billi ka', false, 'r', 'pro', { gif: true })).askedSeconds).toBeUndefined();
    expect((await svc.plan('10 second ka video banao billi ka', false, 'r', 'pro')).askedSeconds).toBe(10);
    // A length from earlier in the chat is used, but the note is only for a length asked now
    expect((await svc.plan('isme fireworks daalo', false, 'r', 'pro', {}, 'User: 10 second ka video')).askedSeconds).toBeUndefined();
  });

  it('says the plan limit, the lengths a model makes, or just the length made', async () => {
    const { lengthNote } = await import('./video-generation.service.js');
    const veo = VIDEO_MODELS.veoLite.durations;
    expect(lengthNote('20 second ka video banao', 20, 10, 10)).toMatch(/max 10 second/);
    expect(lengthNote('10 second ka video banao', 10, 8, 10, VIDEO_MODELS.grokLite.durations)).toMatch(/is baar ye 8 second/);
    expect(lengthNote('10 second ka video banao', 10, 8, 10)).toMatch(/is baar ye 8 second/);
    // Pro, 9 s asked: Veo's longest is 8 s
    expect(lengthNote('9 second ka video banao', 9, 8, 10, veo)).toBe('(Aapne 9 second maange the; is tarah ka video 4, 6 ya 8 second ka hi banta hai, isliye ye 8 second ka hai.)');
  });

  // Dec 2026 (prod): "ye 4 second ka hai, awaaz wala model itna hi lamba bana sakta hai": wrong, Veo
  // makes 8 s; it can't make 5, and 6 is over the free plan's 5 s. Users shouldn't hear about "models"
  it('free plan, 5 s asked on Veo: the lengths it makes and the plan limit, never "the model"', async () => {
    const { lengthNote } = await import('./video-generation.service.js');
    const veo = VIDEO_MODELS.veoLite.durations;
    const hinglish = lengthNote('mujhe ek 5 sec ki video do jisme christmas pr snow fall ho rha ho', 5, 4, 5, veo);
    expect(hinglish).toBe('(Aapne 5 second maange the; is tarah ka video 4, 6 ya 8 second ka hi banta hai, aur abhi ek video max 5 second ka ban sakta hai, isliye ye 4 second ka hai.)');
    expect(hinglish).not.toMatch(/model/i);
    expect(lengthNote('make a 5 second video of snowfall', 5, 4, 5, veo)).toBe(
      '(You asked for 5 seconds; this kind of video comes in 4, 6 or 8 seconds, and one video can be up to 5 seconds right now, so this one is 4 seconds.)',
    );
    expect(lengthNote('बर्फ़ गिरने का 5 सेकंड का वीडियो बनाओ', 5, 4, 5, veo)).toMatch(/^\(आपने 5 सेकंड माँगे थे; इस तरह का वीडियो 4, 6 या 8 सेकंड का ही बनता है, और अभी/);
  });
});
