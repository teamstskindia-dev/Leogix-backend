import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from './prisma/prisma.service.js';

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);

  constructor(private readonly prisma: PrismaService) {}

  getHello(): string {
    return 'Leogix Backend API is running!';
  }

  // Public endpoint: report up/down only, never internal error details or user counts
  async getHealth() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch (err: any) {
      this.logger.error(`Health check DB error: ${err.message}`);
      throw new ServiceUnavailableException({ status: 'error', database: 'unavailable' });
    }

    return {
      status: 'ok',
      database: 'connected',
      timestamp: new Date().toISOString(),
    };
  }
}
