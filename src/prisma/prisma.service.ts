import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

// The first connection can be slow (e.g. Supabase's IPv6-only direct host often takes 6s+ on a
// cold network path, longer than Prisma's 5s connect timeout), so a failed start is retried
const CONNECT_ATTEMPTS = 5;
const RETRY_DELAY_MS = 2000;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit() {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.$connect();
        this.logger.log('Connected to Supabase PostgreSQL database');
        return;
      } catch (err) {
        // P1001 = can't reach the server, P1002 = it timed out: worth another try
        const code = (err as { errorCode?: string }).errorCode;
        if (attempt >= CONNECT_ATTEMPTS || (code !== 'P1001' && code !== 'P1002')) throw err;
        this.logger.warn(`Database not reachable yet (attempt ${attempt}/${CONNECT_ATTEMPTS}); retrying in ${(RETRY_DELAY_MS * attempt) / 1000}s`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('Disconnected from database');
  }
}
