import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer, { type Transporter } from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  // Link / code included in the message; printed to the console in development when no provider is set
  devLink?: string;
  devCode?: string;
}

/**
 * Transactional email (password reset, email verification).
 * Provider, in order: SMTP via Nodemailer (SMTP_HOST, e.g. Gmail with an app password),
 * then Resend's HTTP API (RESEND_API_KEY). MAIL_FROM is required for both. Without a provider:
 *  - development: the link is printed to the server console so flows can be tested
 *  - production: nothing is sent and an error is logged (links are never written to prod logs)
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private smtp?: Transporter;

  constructor(private readonly config: ConfigService) {}

  get appUrl(): string {
    return (this.config.get<string>('APP_URL') || 'http://localhost:3000').replace(/\/$/, '');
  }

  private get provider(): 'smtp' | 'resend' | null {
    if (!this.config.get<string>('MAIL_FROM')) return null;
    if (this.config.get<string>('SMTP_HOST')) return 'smtp';
    if (this.config.get<string>('RESEND_API_KEY')) return 'resend';
    return null;
  }

  isConfigured() {
    return this.provider !== null;
  }

  private smtpTransport(): Transporter {
    if (!this.smtp) {
      const port = Number(this.config.get<string>('SMTP_PORT')) || 465;
      this.smtp = nodemailer.createTransport({
        host: this.config.get<string>('SMTP_HOST'),
        port,
        secure: port === 465, // 587 upgrades with STARTTLS
        auth: { user: this.config.get<string>('SMTP_USER'), pass: this.config.get<string>('SMTP_PASS') },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
    }
    return this.smtp;
  }

  /** Never throws: auth flows must not leak whether sending worked. */
  async send(message: MailMessage): Promise<boolean> {
    const provider = this.provider;
    const from = this.config.get<string>('MAIL_FROM')!;

    if (!provider) {
      if (this.config.get<string>('NODE_ENV') === 'production') {
        this.logger.error(`Email provider not configured; could not send "${message.subject}"`);
      } else {
        this.logger.warn(
          `[DEV] Email provider not configured. "${message.subject}" for ${message.to}` +
            (message.devLink ? `\n      Link: ${message.devLink}` : '') +
            (message.devCode ? `\n      Code: ${message.devCode}` : ''),
        );
      }
      return false;
    }

    try {
      if (provider === 'smtp') {
        await this.smtpTransport().sendMail({ from, to: message.to, subject: message.subject, text: message.text, html: message.html });
        return true;
      }
      const apiKey = this.config.get<string>('RESEND_API_KEY');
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

/** Email carrying a one-time code (sign-up verification). */
export function codeEmail(opts: { heading: string; body: string; code: string; footer: string }) {
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
<tr><td>
<h1 style="margin:0 0 12px;font-size:20px">${escapeHtml(opts.heading)}</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#3f3f46">${escapeHtml(opts.body)}</p>
<div style="font-size:32px;font-weight:700;letter-spacing:8px;font-family:Menlo,Consolas,monospace;background:#f4f4f5;border-radius:10px;padding:16px;text-align:center">${escapeHtml(opts.code)}</div>
<p style="margin:20px 0 0;font-size:12px;line-height:1.6;color:#71717a">${escapeHtml(opts.footer)}</p>
</td></tr></table></body></html>`;
  const text = `${opts.heading}\n\n${opts.body}\n\n${opts.code}\n\n${opts.footer}`;
  return { html, text };
}
