import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { UserThrottlerGuard } from './user-throttler.guard.js';
import { RedisThrottlerStorage } from './redis-throttler.storage.js';
import { MaintenanceModule } from './maintenance/maintenance.module.js';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AiModule } from './ai/ai.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ChatModule } from './chat/chat.module.js';
import { AuthModule } from './auth/auth.module.js';
import { LlmModule } from './llm/llm.module.js';
import { MailModule } from './mail/mail.module.js';
import { QuotaModule } from './quota/quota.module.js';
import { BillingModule } from './billing/billing.module.js';
import { UploadsModule } from './uploads/uploads.module.js';
import { AdminModule } from './admin/admin.module.js';
import { ProjectsModule } from './projects/projects.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        // REDIS_URL: limits shared by every instance and kept across restarts. Without it they are
        // kept in this process only (fine for one instance; with several, each counts separately).
        const redisUrl = config.get<string>('REDIS_URL');
        if (!redisUrl && config.get<string>('NODE_ENV') === 'production') {
          new Logger('Throttler').warn('REDIS_URL is not set: rate limits are per instance and reset on every restart');
        }
        return {
          throttlers: [
            { name: 'short', ttl: 1000, limit: 5 },
            { name: 'medium', ttl: 10000, limit: 30 },
            { name: 'long', ttl: 60000, limit: 100 },
          ],
          ...(redisUrl ? { storage: new RedisThrottlerStorage(redisUrl) } : {}),
        };
      },
    }),
    PrismaModule,
    AuthModule,
    LlmModule,
    MailModule,
    QuotaModule,
    BillingModule,
    UploadsModule,
    AiModule,
    ChatModule,
    AdminModule,
    ProjectsModule,
    MaintenanceModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      // Counted per signed-in user (per IP for guests)
      useClass: UserThrottlerGuard,
    },
  ],
})
export class AppModule {}
