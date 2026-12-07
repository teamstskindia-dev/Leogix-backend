import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Accounts with no limits at all (QUOTA_UNLIMITED_EMAILS, comma-separated, e.g. the team's own):
 * Pro models, and no daily message / search / image / video limits or monthly budget.
 */
function readDiskEmails(): string[] {
  try {
    const envPath = resolve(process.cwd(), '.env');
    if (!existsSync(envPath)) return [];
    const content = readFileSync(envPath, 'utf8');
    const match = content.match(/^\s*QUOTA_UNLIMITED_EMAILS\s*=\s*(.*)$/m);
    if (!match) return [];
    return match[1].split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  } catch {
    return [];
  }
}

// The .env file is read again at most once a minute (an edit still applies without a restart),
// never on every request: this is asked several times per message
const DISK_CACHE_MS = 60_000;
let diskCache: { at: number; emails: string[] } | undefined;

function cachedDiskEmails(): string[] {
  const now = Date.now();
  if (!diskCache || now - diskCache.at > DISK_CACHE_MS) diskCache = { at: now, emails: readDiskEmails() };
  return diskCache.emails;
}

export function unlimitedEmails(env: Record<string, string | undefined> = process.env): Set<string> {
  const fromEnv = (env.QUOTA_UNLIMITED_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const fromDisk = env === process.env ? cachedDiskEmails() : [];
  return new Set([...fromEnv, ...fromDisk]);
}

export function isUnlimitedUser(user?: { email?: string | null }, env: Record<string, string | undefined> = process.env): boolean {
  return !!user?.email && unlimitedEmails(env).has(user.email.trim().toLowerCase());
}
