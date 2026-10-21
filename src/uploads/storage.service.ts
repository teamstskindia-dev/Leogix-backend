import { Injectable, Logger } from '@nestjs/common';

/**
 * Supabase Storage over its REST API (no SDK needed). Files go into one private bucket that only
 * the backend can read, with the service-role key; the browser always goes through the backend.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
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
    const res = await fetch(this.objectUrl(path, 'object/authenticated'), { headers: this.headers() });
    if (!res.ok) throw new Error(`Storage download failed (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async remove(path: string): Promise<void> {
    const res = await fetch(this.objectUrl(path), { method: 'DELETE', headers: this.headers() });
    if (!res.ok && res.status !== 404) this.logger.warn(`Could not delete ${path} from storage (HTTP ${res.status})`);
  }
}
