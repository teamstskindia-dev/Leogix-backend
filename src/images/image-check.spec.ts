import { afterEach, describe, expect, it, vi } from 'vitest';
import { criticalCount, ImageCheckService, readReport } from './image-check.service.js';

const PICTURE = { data: Buffer.from('png'), mediaType: 'image/png' };
const INPUT = { requestId: 'r', userText: 'keep only one lamp and give edit image again', prompt: 'Remove the second lamp. Change nothing else.', context: 'Leo: …', originals: ['data:image/png;base64,ORIG'] };

function make(content: string | Error) {
  const client = {
    isConfigured: () => true,
    complete: vi.fn(async () => {
      if (content instanceof Error) throw content;
      return { content, finishReason: 'stop', usage: { providerCostUsd: 0.03 } };
    }),
  };
  return { service: new ImageCheckService(client as any), client };
}

describe('ImageCheckService', () => {
  afterEach(() => {
    delete process.env.IMAGE_CHECK;
    delete process.env.IMAGE_CHECK_MODEL;
  });

  it('asks a vision model that thinks hard, showing the request, the original and then the new picture', async () => {
    const { service, client } = make(JSON.stringify({ problems: [], prompt: '', note: '' }));
    const report = await service.check(PICTURE, INPUT);
    expect(report).toMatchObject({ evaluated: true, passed: true, problems: [], costUsd: 0.03 });
    const call = (client.complete.mock.calls[0] as any)[0];
    expect(call.model).toBe('anthropic/claude-sonnet-5.5');
    expect(call.reasoningEffort).toBe('high');
    expect(call.maxTokens).toBeGreaterThanOrEqual(8000);
    const parts = call.messages[1].content;
    expect(parts[0].text).toContain('keep only one lamp');
    expect(parts[0].text).toContain('This was an EDIT');
    expect(parts.map((p: any) => p.image_url?.url ?? p.text?.slice(0, 15))).toEqual([parts[0].text.slice(0, 15), 'data:image/png;base64,ORIG', 'The NEW picture', `data:image/png;base64,${PICTURE.data.toString('base64')}`]);
    // The note is written in the user's language
    expect(call.messages[0].content).toContain('in English');
  });

  // Ronaldo at Wankhede: the bowler ran in from behind the batsman, and the picture was delivered (24 Dec 2026)
  it('a scene that could not really happen is critical (a bowler running in from behind the batsman), unless the user asked for it', async () => {
    const { service, client } = make(JSON.stringify({ problems: [], prompt: '', note: '' }));
    await service.check(PICTURE, INPUT);
    const guide = (client.complete.mock.calls[0] as any)[0].messages[0].content as string;
    expect(guide).toContain('- The scene could really happen: who stands where and which way each person faces');
    expect(guide).toContain('in cricket the bowler runs in from the far end of the pitch towards the batsman, never from behind him');
    expect(guide).toContain('A scene that could not happen is critical, unless the user asked for something impossible or fantastical.');
  });

  it('a critical problem fails the picture, with a corrected instruction and a note for the user', () => {
    const report = readReport(
      JSON.stringify({
        problems: [
          { issue: 'Two lamps are still on the table', severity: 'critical' },
          { issue: 'Slightly softer shadows', severity: 'minor' },
        ],
        prompt: 'Remove the right-hand lamp so one remains. Change nothing else.',
        note: 'The second lamp is still there.',
      }),
    );
    expect(report.passed).toBe(false);
    expect(criticalCount({ ...report, latencyMs: 0 })).toBe(1);
    expect(report.fixPrompt).toContain('Remove the right-hand lamp');
    expect(report.note).toBe('The second lamp is still there.');
  });

  it('only minor problems pass, and their prompt and note are ignored', () => {
    const report = readReport(JSON.stringify({ problems: [{ issue: 'colours a bit warm', severity: 'minor' }], prompt: 'x', note: 'y' }));
    expect(report).toMatchObject({ passed: true, problems: [{ issue: 'colours a bit warm', severity: 'minor' }] });
    expect(report.fixPrompt).toBeUndefined();
    expect(report.note).toBeUndefined();
  });

  it('never throws: a failed or unreadable check delivers the picture unchecked', async () => {
    expect(await make(new Error('timeout')).service.check(PICTURE, INPUT)).toMatchObject({ evaluated: false, passed: true });
    expect(await make('I cannot see the picture').service.check(PICTURE, INPUT)).toMatchObject({ evaluated: false, passed: true });
  });

  it('IMAGE_CHECK=off turns it off; IMAGE_CHECK_MODEL picks the model', async () => {
    process.env.IMAGE_CHECK = 'off';
    const off = make('{}');
    expect(await off.service.check(PICTURE, INPUT)).toMatchObject({ evaluated: false, skipped: 'picture checks are turned off' });
    expect(off.client.complete).not.toHaveBeenCalled();
    delete process.env.IMAGE_CHECK;
    process.env.IMAGE_CHECK_MODEL = 'google/some-vision-model';
    const other = make(JSON.stringify({ problems: [] }));
    await other.service.check(PICTURE, { ...INPUT, originals: [] });
    expect((other.client.complete.mock.calls[0] as any)[0].model).toBe('google/some-vision-model');
  });
});
