import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AuthTokenService } from './auth-token.service.js';

function makeService() {
  const rows: any[] = [];
  const prisma = {
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    authToken: {
      deleteMany: vi.fn(async ({ where }: any) => {
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].userId === where.userId && rows[i].type === where.type && !rows[i].usedAt) rows.splice(i, 1);
        }
      }),
      create: vi.fn(async ({ data }: any) => rows.push({ id: String(rows.length + 1), usedAt: null, ...data })),
      findUnique: vi.fn(async ({ where }: any) => rows.find((r) => r.tokenHash === where.tokenHash) ?? null),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id && !r.usedAt);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  return { service: new AuthTokenService(prisma as any), rows };
}

describe('AuthTokenService', () => {
  it('stores only a hash of the token', async () => {
    const { service, rows } = makeService();
    const raw = await service.issue('u1', 'password_reset');
    expect(rows[0].tokenHash).toBe(createHash('sha256').update(raw).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(raw);
  });

  it('consumes a token exactly once', async () => {
    const { service } = makeService();
    const raw = await service.issue('u1', 'password_reset');
    await expect(service.consume(raw, 'password_reset')).resolves.toBe('u1');
    await expect(service.consume(raw, 'password_reset')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects expired tokens, wrong types and garbage', async () => {
    const { service, rows } = makeService();
    const raw = await service.issue('u1', 'email_verify');
    await expect(service.consume(raw, 'password_reset')).rejects.toBeInstanceOf(BadRequestException);
    rows[0].expiresAt = new Date(Date.now() - 1000);
    await expect(service.consume(raw, 'email_verify')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.consume('nope', 'email_verify')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('invalidates the previous unused link when a new one is requested', async () => {
    const { service } = makeService();
    const first = await service.issue('u1', 'password_reset');
    const second = await service.issue('u1', 'password_reset');
    await expect(service.consume(first, 'password_reset')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.consume(second, 'password_reset')).resolves.toBe('u1');
  });
});
