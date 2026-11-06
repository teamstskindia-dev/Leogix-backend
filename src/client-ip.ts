import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const CLIENT_IP_HEADER = 'x-leo-client-ip';
export const PROXY_SECRET_HEADER = 'x-leo-proxy-secret';

function sameSecret(given: string, expected: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The browser talks to the Next.js app, which calls this backend from its own server (and
 * Traefik sits in between), so req.ip is the proxy's address for every guest. The Next.js
 * app sends the visitor's IP in X-Leo-Client-IP with a shared secret (PROXY_SECRET); only then
 * is it used for guest quotas and rate limits. Without the secret the header is ignored, so a
 * caller can't pick a new IP to get a fresh allowance.
 */
export function clientIpMiddleware(secret: string | undefined) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const given = req.headers[PROXY_SECRET_HEADER];
    const ip = req.headers[CLIENT_IP_HEADER];
    delete req.headers[PROXY_SECRET_HEADER];
    if (secret && typeof given === 'string' && typeof ip === 'string' && sameSecret(given, secret)) {
      const clean = ip.trim().slice(0, 64);
      if (/^[0-9a-fA-F:.]+$/.test(clean)) {
        // req.ip / req.ips are getters on Express' request: shadow them on this request
        Object.defineProperty(req, 'ip', { value: clean, configurable: true });
        Object.defineProperty(req, 'ips', { value: [clean], configurable: true });
      }
    }
    next();
  };
}
