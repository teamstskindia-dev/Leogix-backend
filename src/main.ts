import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { printStartupBanner } from './startup-banner.js';
import { clientIpMiddleware } from './client-ip.js';

async function bootstrap() {
  // rawBody: payment webhooks are verified against the exact bytes the provider signed
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  const logger = new Logger('Bootstrap');
  const isProduction = process.env.NODE_ENV === 'production';

  // Chat history payloads can exceed Express' 100kb default
  // 4mb: voice clips (about a minute of 16 kHz WAV, base64) are sent as JSON
  app.useBodyParser('json', { limit: '4mb' });

  // Behind a load balancer / reverse proxy, use the real client IP for rate limiting
  if (process.env.TRUST_PROXY) {
    app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
  }
  // The visitor's IP as sent by the Next.js app (with PROXY_SECRET), whatever proxies are in between
  app.use(clientIpMiddleware(process.env.PROXY_SECRET));

  // Global Validation Pipe for payload sanitization & DTO validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // ALLOWED_ORIGIN accepts a comma-separated list, e.g. "https://leogix.ai,https://www.leogix.ai"
  const allowedOrigins = (process.env.ALLOWED_ORIGIN ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (!isProduction) {
    allowedOrigins.push('http://localhost:3000', 'http://127.0.0.1:3000');
  }
  if (isProduction && !process.env.PROXY_SECRET) {
    logger.warn(
      'PROXY_SECRET is not set: behind the Next.js proxy every guest shares one IP, so guest quotas and rate limits apply to everyone together',
    );
  }
  if (isProduction && allowedOrigins.length === 0) {
    logger.warn('ALLOWED_ORIGIN is not set: browser cross-origin requests will be blocked');
  }
  app.enableCors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });
  app.enableShutdownHooks();
  const port = process.env.PORT ?? 8080;
  await app.listen(port);
  logger.log(`Ask Leo backend is running on port ${port}`);
  printStartupBanner({ port, environment: process.env.NODE_ENV ?? 'development' });
}
void bootstrap();
