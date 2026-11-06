import { describe, expect, it } from 'vitest';
import { clientIpMiddleware } from './client-ip.js';

const run = (secret: string | undefined, headers: Record<string, string>) => {
  const req: any = { headers: { ...headers }, ip: '10.0.0.5', ips: [] };
  clientIpMiddleware(secret)(req, {} as any, () => undefined);
  return req;
};

describe('clientIpMiddleware', () => {
  it("uses the visitor's IP sent by the Next.js app with the shared secret", () => {
    const req = run('s3cret', { 'x-leo-client-ip': '203.0.113.7', 'x-leo-proxy-secret': 's3cret' });
    expect(req.ip).toBe('203.0.113.7');
    expect(req.ips).toEqual(['203.0.113.7']);
    expect(req.headers['x-leo-proxy-secret']).toBeUndefined();
  });

  it('ignores the header without the right secret, so a caller cannot pick a fresh IP', () => {
    expect(run('s3cret', { 'x-leo-client-ip': '203.0.113.7', 'x-leo-proxy-secret': 'guess' }).ip).toBe('10.0.0.5');
    expect(run('s3cret', { 'x-leo-client-ip': '203.0.113.7' }).ip).toBe('10.0.0.5');
    expect(run(undefined, { 'x-leo-client-ip': '203.0.113.7', 'x-leo-proxy-secret': '' }).ip).toBe('10.0.0.5');
    expect(run('s3cret', { 'x-leo-client-ip': 'not an ip', 'x-leo-proxy-secret': 's3cret' }).ip).toBe('10.0.0.5');
  });
});
