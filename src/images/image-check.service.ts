import { Injectable, Logger } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { replyLanguage } from './image-generation.service.js';

export interface ImageProblem {
  // What is wrong, in a few words
  issue: string;
  // critical: the user would say the picture is wrong or doesn't do what they asked
  severity: 'critical' | 'minor';
}

export interface ImageCheckReport {
  // false: no check was made (turned off, the vision model failed); `skipped` says why
  evaluated: boolean;
  skipped?: string;
  // No critical problem (true when not evaluated: the picture is delivered as is)
  passed: boolean;
  problems: ImageProblem[];
  // A corrected instruction for the image model that fixes every critical problem
  fixPrompt?: string;
  // For the user, in their language: what is still not right in this picture
  note?: string;
  model?: string;
  costUsd?: number;
  latencyMs: number;
}

export interface ImageCheckInput {
  requestId: string;
  // The user's own words: the picture is judged against what they asked, not only Leo's prompt
  userText: string;
  // The instruction the image model was given
  prompt: string;
  // The conversation, for what "it", "the fix" or "same but…" refers to
  context?: string;
  // For an edit: the pictures that were changed (data URLs), to compare what had to stay
  originals: string[];
}

const GUIDE = (language: string) => `You check a picture an AI image model just made, before it is shown to the user. You get the user's request, the conversation before it, the instruction the image model was given, the original picture(s) when it was an edit, and last the NEW picture. Look at every detail the request names, and count things.

Check:
- Everything the user asked for is in the new picture: each thing, the right number of each, in the right place, size and colour. No thing is duplicated or added that changes the meaning.
- Words that must appear are spelled exactly; no garbled or extra text.
- Edits: the requested change happened, and everything that should stay is unchanged compared with the original (people and faces, text, layout, objects, connections). A change that was asked for but not made is critical.
- Technical, factual or instructional pictures (diagrams, wiring, circuits, maps, charts, labelled drawings, steps): every connection, label, number and value is correct and consistent with the request and with what Leo explained in the conversation. A picture that looks right but would be wrong if someone followed it is critical.
- Severe defects: distorted faces, hands or bodies, melted or merged objects, unreadable required text.
- The scene could really happen: who stands where and which way each person faces (in a sport, each player where they really stand: in cricket the bowler runs in from the far end of the pitch towards the batsman, never from behind him). A scene that could not happen is critical, unless the user asked for something impossible or fantastical.
- Judge only what the request asks for: reasonable creative choices the user did not rule out are fine.

Reply with JSON only:
{"problems": [{"issue": "...", "severity": "critical"}], "prompt": "...", "note": "..."}
- problems: every problem found, each in a few words; [] when the picture is right. severity "critical" when the user would say the picture is wrong or doesn't do what they asked; otherwise "minor".
- prompt: only when there is a critical problem: a complete, corrected instruction for the image model that fixes every critical problem. For an edit, write it as an edit of the ORIGINAL picture: the requested change, then each fix stated concretely (what goes where, what is added or removed), then "Change nothing else." Otherwise "".
- note: only when there is a critical problem: one or two short sentences for the user, in ${language}, saying plainly what is still not right in this picture (no apology, no promise). Otherwise "".`;

/**
 * Checks each picture Leo makes before it is shown: a vision model that thinks carefully compares
 * it with the request (and, for an edit, the original picture) and lists what is wrong, with a
 * corrected instruction for one more try. Pictures that looked right but were wrong (a missing
 * change, a duplicated part, a broken connection) were delivered as done (15 Dec 2026).
 */
@Injectable()
export class ImageCheckService {
  private readonly logger = new Logger(ImageCheckService.name);

  constructor(private readonly client: OpenRouterClient) {}

  /** Why no check can be made, or undefined when it can. IMAGE_CHECK=off turns it off. */
  unavailable(): string | undefined {
    if (/^(off|false|0)$/i.test(process.env.IMAGE_CHECK ?? '')) return 'picture checks are turned off';
    if (!this.client.isConfigured()) return 'OpenRouter is not configured';
    return undefined;
  }

  /** A strong vision model; IMAGE_CHECK_MODEL overrides. */
  model(): string {
    return process.env.IMAGE_CHECK_MODEL || 'anthropic/claude-sonnet-5.5';
  }

  /** Never throws: a failed check is reported as not evaluated, and the picture is delivered as is. */
  async check(picture: { data: Buffer; mediaType: string }, input: ImageCheckInput): Promise<ImageCheckReport> {
    const startedAt = Date.now();
    const skip = (why: string): ImageCheckReport => ({ evaluated: false, skipped: why, passed: true, problems: [], latencyMs: Date.now() - startedAt });
    const why = this.unavailable();
    if (why) return skip(why);
    const model = this.model();
    try {
      const res = await this.client.complete({
        requestId: `${input.requestId}:image-check`,
        model,
        // High thinking: the thinking counts against max_tokens, so room for it plus the JSON
        maxTokens: 12_000,
        reasoningEffort: 'high',
        jsonMode: true,
        timeoutMs: Number(process.env.IMAGE_CHECK_TIMEOUT_MS) || 120_000,
        messages: [
          { role: 'system', content: GUIDE(replyLanguage(input.userText)) },
          {
            role: 'user',
            content: [
              { type: 'text', text: describe(input) },
              ...input.originals.slice(0, 2).map((url) => ({ type: 'image_url' as const, image_url: { url } })),
              { type: 'text', text: 'The NEW picture:' },
              { type: 'image_url' as const, image_url: { url: `data:${picture.mediaType};base64,${picture.data.toString('base64')}` } },
            ],
          },
        ],
      });
      if (!res.content?.includes('{')) throw new Error(`no JSON from ${model} (finish: ${res.finishReason ?? 'unknown'}): "${(res.content ?? '').slice(0, 120)}"`);
      return { ...readReport(res.content), model, costUsd: res.usage.providerCostUsd, latencyMs: Date.now() - startedAt };
    } catch (err) {
      this.logger.warn(`[${input.requestId}] Picture check failed (${(err as Error).message}); delivering the picture unchecked`);
      return { ...skip(`check failed: ${(err as Error).message}`.slice(0, 200)), model };
    }
  }
}

/** The checker's JSON, cleaned: "passed" is decided here (no critical problem), not by the model. */
export function readReport(content: string): Omit<ImageCheckReport, 'latencyMs'> {
  const json = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
  const problems: ImageProblem[] = (Array.isArray(json.problems) ? json.problems : [])
    .filter((p: any) => typeof p?.issue === 'string' && p.issue.trim())
    .map((p: any) => ({ issue: p.issue.trim().slice(0, 300), severity: p.severity === 'critical' ? 'critical' : 'minor' }))
    .slice(0, 10);
  const critical = problems.some((p) => p.severity === 'critical');
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  return {
    evaluated: true,
    passed: !critical,
    problems,
    ...(critical && text(json.prompt, 3000) ? { fixPrompt: text(json.prompt, 3000) } : {}),
    ...(critical && text(json.note, 400) ? { note: text(json.note, 400) } : {}),
  };
}

function describe(input: ImageCheckInput): string {
  return [
    `The user's request (any language): """${input.userText.slice(0, 2000)}"""`,
    input.context?.trim() ? `The conversation before it:\n<conversation>\n${input.context.slice(-6000)}\n</conversation>` : '',
    `The instruction the image model was given: """${input.prompt.slice(0, 3000)}"""`,
    input.originals.length ? `This was an EDIT. The original picture(s) come next, then the new picture.` : 'This was a NEW picture (no original).',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** How many critical problems a report found (an unchecked picture counts as none). */
export const criticalCount = (r: ImageCheckReport) => r.problems.filter((p) => p.severity === 'critical').length;
