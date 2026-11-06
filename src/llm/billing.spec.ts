import { describe, expect, it } from 'vitest';
import { isBillingError } from './billing.js';

describe('isBillingError', () => {
  it('spots a used-up key or account, whatever the status code', () => {
    expect(isBillingError(403, 'Key limit exceeded (total limit). Manage it using https://openrouter.ai/... $5.18 of $5.00 used; does not reset.')).toBe(true);
    expect(isBillingError(402, 'Insufficient credits')).toBe(true);
    expect(isBillingError(401, 'No auth credentials found')).toBe(true);
  });

  it('leaves ordinary failures alone (backups may still work)', () => {
    expect(isBillingError(503, 'overloaded')).toBe(false);
    expect(isBillingError(429, 'Rate limit exceeded')).toBe(false);
    expect(isBillingError(400, 'aspect_ratio not allowed')).toBe(false);
  });
});
