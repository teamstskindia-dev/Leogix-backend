/**
 * Accounts with no limits at all (QUOTA_UNLIMITED_EMAILS, comma-separated, e.g. the team's own):
 * Pro models, and no daily message / search / image / video limits or monthly budget.
 */
export function unlimitedEmails(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.QUOTA_UNLIMITED_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isUnlimitedUser(user?: { email?: string | null }, env: Record<string, string | undefined> = process.env): boolean {
  return !!user?.email && unlimitedEmails(env).has(user.email.trim().toLowerCase());
}
