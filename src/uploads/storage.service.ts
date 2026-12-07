import { Injectable, Logger } from '@nestjs/common';

// A hung storage request must not hold a chat or a page open forever
const API_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 60_000;
// Signed links (pictures / videos shown in the page) last an hour and are reused while 10+ minutes remain
const SIGNED_URL_TTL_S = 3600;
const SIGNED_URL_MIN_LEFT_MS = 10 * 60_000;
const SIGNED_CACHE_SIZE = 5000;

/**
 * Supabase Storage over its REST API (no SDK needed). Files go into one private bucket that only
 * the backend can read, with the service-role key. The browser gets a file either through the
 * backend or, after the backend checked it is the user's, from a short-lived signed link.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly signed = new Map<string, { url: string; expiresAt: number }>();
  // The dashboard also shows the URL as ".../rest/v1/": only the project's base URL is needed
  private readonly baseUrl = (process.env.SUPABASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(rest|storage)\/v1$/, '');
  private readonly key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  private readonly bucket = process.env.SUPABASE_STORAGE_BUCKET || 'attachments';
  private bucketReady = false;

  isConfigured() {
    return !!this.baseUrl && !!this.key;
  }

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.key}`, apikey: this.key, ...extra };
  }

  private objectUrl(path: string, prefix = 'object') {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    return `${this.baseUrl}/storage/v1/${prefix}/${this.bucket}/${encoded}`;
  }

  /** Creates the private bucket the first time it is missing, so setup is only the two env vars. */
  private async ensureBucket() {
    if (this.bucketReady) return;
    const res = await fetch(`${this.baseUrl}/storage/v1/bucket`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    // 409 / "already exists" is fine
    if (!res.ok && res.status !== 409 && !/already exists/i.test(await res.text().catch(() => ''))) {
      throw new Error(`Could not create storage bucket "${this.bucket}" (HTTP ${res.status})`);
    }
    this.bucketReady = true;
    this.logger.log(`Storage bucket "${this.bucket}" is ready`);
  }

  async put(path: string, data: Buffer, contentType: string): Promise<void> {
    const upload = () =>
      fetch(this.objectUrl(path), {
        method: 'POST',
        headers: this.headers({ 'Content-Type': contentType, 'x-upsert': 'false' }),
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      });
    let res = await upload();
    if (!res.ok && /bucket not found/i.test(await res.clone().text().catch(() => ''))) {
      await this.ensureBucket();
      res = await upload();
    }
    if (!res.ok) throw new Error(`Storage upload failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`);
    this.bucketReady = true;
  }

  async get(path: string): Promise<Buffer> {
    const res = await fetch(this.objectUrl(path, 'object/authenticated'), {
      headers: this.headers(),
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Storage download failed (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async remove(path: string): Promise<void> {
    const res = await fetch(this.objectUrl(path), { method: 'DELETE', headers: this.headers(), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (!res.ok && res.status !== 404) this.logger.warn(`Could not delete ${path} from storage (HTTP ${res.status})`);
  }

  /** Deletes many files (e.g. a deleted chat's or account's), 100 per call. Never throws. */
  async removeMany(paths: string[]): Promise<void> {
    if (!this.isConfigured()) return;
    const unique = [...new Set(paths.filter(Boolean))];
    for (let i = 0; i < unique.length; i += 100) {
      const prefixes = unique.slice(i, i + 100);
      try {
        const res = await fetch(`${this.baseUrl}/storage/v1/object/${this.bucket}`, {
          method: 'DELETE',
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ prefixes }),
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (!res.ok) this.logger.warn(`Could not delete ${prefixes.length} file(s) from storage (HTTP ${res.status})`);
      } catch (err) {
        this.logger.warn(`Could not delete ${prefixes.length} file(s) from storage: ${(err as Error).message}`);
      }
    }
  }

  /**
   * A short-lived link the browser can load the file from directly (no bytes through this server).
   * With `download`, the file is saved under that name instead of shown. Links are reused for most
   * of their lifetime, so a page full of pictures doesn't sign each one on every view.
   */
  async signedUrl(path: string, download?: string): Promise<string> {
    const now = Date.now();
    const cached = this.signed.get(path);
    let url = cached && cached.expiresAt - now > SIGNED_URL_MIN_LEFT_MS ? cached.url : undefined;
    if (!url) {
      const res = await fetch(this.objectUrl(path, 'object/sign'), {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_S }),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Storage signing failed (HTTP ${res.status})`);
      const { signedURL } = (await res.json()) as { signedURL?: string };
      if (!signedURL) throw new Error('Storage signing returned no URL');
      url = `${this.baseUrl}/storage/v1${signedURL.startsWith('/') ? '' : '/'}${signedURL}`;
      this.signed.set(path, { url, expiresAt: now + SIGNED_URL_TTL_S * 1000 });
      if (this.signed.size > SIGNED_CACHE_SIZE) this.signed.delete(this.signed.keys().next().value!);
    }
    return download ? `${url}${url.includes('?') ? '&' : '?'}download=${encodeURIComponent(download)}` : url;
  }

  /** Forgets a cached link (the file was deleted). */
  forget(path: string) {
    this.signed.delete(path);
  }
}
