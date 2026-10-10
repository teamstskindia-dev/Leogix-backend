import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  // Link included in the message; printed to the console in development when no provider is set
  devLink?: string;
}

/**
 * Transactional email (password reset, email verification).
 * Uses Resend's HTTP API when RESEND_API_KEY + MAIL_FROM are set. Without a provider:
 *  - development: the link is printed to the server console so flows can be tested
 *  - production: nothing is sent and an error is logged (links are never written to prod logs)
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(private readonly config: ConfigService) {}

  get appUrl(): string {
    return (this.config.get<string>('APP_URL') || 'http://localhost:3000').replace(/\/$/, '');
  }

  isConfigured() {
    return !!this.config.get<string>('RESEND_API_KEY') && !!this.config.get<string>('MAIL_FROM');
  }

  /** Never throws: auth flows must not leak whether sending worked. */
  async send(message: MailMessage): Promise<boolean> {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('MAIL_FROM');

    if (!apiKey || !from) {
      if (this.config.get<string>('NODE_ENV') === 'production') {
        this.logger.error(`Email provider not configured; could not send "${message.subject}"`);
      } else {
        this.logger.warn(
          `[DEV] Email provider not configured. "${message.subject}" for ${message.to}` +
            (message.devLink ? `\n      Link: ${message.devLink}` : ''),
        );
      }
      return false;
    }

    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [message.to], subject: message.subject, text: message.text, html: message.html }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return true;
    } catch (err: any) {
      this.logger.error(`Failed to send "${message.subject}": ${err?.message}`);
      return false;
    }
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Minimal, client-safe email layout with one call-to-action button. */
export function actionEmail(opts: { heading: string; body: string; buttonLabel: string; link: string; footer: string }) {
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
<tr><td>
<h1 style="margin:0 0 12px;font-size:20px">${escapeHtml(opts.heading)}</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#3f3f46">${escapeHtml(opts.body)}</p>
<a href="${escapeHtml(opts.link)}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:10px;font-size:14px;font-weight:600">${escapeHtml(opts.buttonLabel)}</a>
<p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:#71717a">${escapeHtml(opts.footer)}</p>
<p style="margin:12px 0 0;font-size:12px;color:#a1a1aa;word-break:break-all">${escapeHtml(opts.link)}</p>
</td></tr></table></body></html>`;
  const text = `${opts.heading}\n\n${opts.body}\n\n${opts.buttonLabel}: ${opts.link}\n\n${opts.footer}`;
  return { html, text };
}
