import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { BILLING_HINT, isBillingError } from '../llm/billing.js';

// About 75 s of 16 kHz mono 16-bit WAV, base64-encoded
const MAX_AUDIO_BASE64 = 3_400_000;

const TRANSCRIBE_GUIDE = `You transcribe voice messages that a user is dictating into a chat box.
- Write exactly what was said, in order. Don't answer it, summarise it, translate it or add anything.
- English stays English. Hindi or Hinglish (Hindi mixed with English) is written in Hinglish using English letters, e.g. "mujhe kal ki meeting ke liye email likhna hai", never in Devanagari.
- Fix only obvious filler and false starts ("um", repeated words). Add normal punctuation and capitalisation.
- Keep technical words, names and numbers as spoken (React, NestJS, 3 saal, ₹500).
- If there is no clear speech, reply with nothing.
Output only the transcript.`;

/**
 * Voice typing: the browser records a short WAV clip and a small audio-capable model writes it
 * down. Much more accurate than the browser's built-in recogniser for Indian English and Hinglish.
 */
@Injectable()
export class TranscribeService {
  private readonly logger = new Logger(TranscribeService.name);

  constructor(private readonly client: OpenRouterClient) {}

  async transcribe(audioBase64: string, format: string): Promise<{ text: string }> {
    if (!this.client.isConfigured()) throw new ServiceUnavailableException('Voice typing is not available right now.');
    if (audioBase64.length > MAX_AUDIO_BASE64) throw new BadRequestException('That recording is too long. Please keep it under a minute.');
    if (!/^[A-Za-z0-9+/=]+$/.test(audioBase64.slice(0, 200))) throw new BadRequestException('Unsupported audio.');

    try {
      const res = await this.client.complete({
        requestId: `transcribe:${Date.now()}`,
        model: process.env.TRANSCRIBE_MODEL || 'google/gemini-3.5-flash-lite',
        maxTokens: 800,
        temperature: 0,
        timeoutMs: 30_000,
        messages: [
          { role: 'system', content: TRANSCRIBE_GUIDE },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Transcribe this voice message.' },
              { type: 'input_audio', input_audio: { data: audioBase64, format } },
            ],
          },
        ],
      });
      return { text: res.content.trim().replace(/^["“]|["”]$/g, '') };
    } catch (err) {
      const e = err as { message?: string; status?: number; kind?: string };
      // The key's limit / credits ran out: the recording was fine, so don't ask them to speak again
      if (e.kind === 'auth' || isBillingError(e.status, e.message)) {
        this.logger.error(`Transcription failed (${BILLING_HINT}): ${e.message}`);
        throw new ServiceUnavailableException('Voice typing is temporarily unavailable. Please type your message for now.');
      }
      this.logger.warn(`Transcription failed: ${e.message}`);
      throw new ServiceUnavailableException("Couldn't catch that. Please try again.");
    }
  }
}
