/**
 * OpenRouter refuses every request once the API key's spending limit or the account's credits run
 * out ("Key limit exceeded (total limit)", HTTP 403; "Insufficient credits", HTTP 402). Then every
 * model fails the same way, so trying backups is pointless and the admin needs to act.
 */
export function isBillingError(status: number | undefined, message = ''): boolean {
  return (
    status === 401 ||
    status === 402 ||
    /key limit exceeded|insufficient credits|credit limit|out of credits|more credits|negative balance/i.test(message)
  );
}

// For the server log: what to do about it
export const BILLING_HINT = 'OpenRouter key limit or credits used up: raise the key limit or add credits at openrouter.ai';
