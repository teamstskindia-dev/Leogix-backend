import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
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

  if (isProduction && !process.env.ADMIN_EMAILS) {
    logger.warn('ADMIN_EMAILS is not set: no email is an admin (only accounts with role "admin" in the database)');
  }

  // Swagger OpenAPI documentation: not public in production (it maps every endpoint for an
  // attacker) unless SWAGGER_ENABLED=true
  if (!isProduction || process.env.SWAGGER_ENABLED === 'true') setupSwagger(app);

  app.enableShutdownHooks();
  const port = process.env.PORT ?? 8080;
  await app.listen(port);
  logger.log(`Ask Leo backend is running on port ${port}`);
  printStartupBanner({ port, environment: process.env.NODE_ENV ?? 'development' });
}

function setupSwagger(app: NestExpressApplication) {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Ask Leo API - Leogix Backend')
    .setDescription(
      'API documentation for Ask Leo backend: Authentication, AI Chat & Streaming, Projects, Billing, and Administration.',
    )
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'Authorization',
        description: 'Enter your JWT access token',
        in: 'header',
      },
      'JWT-auth',
    )
    .addTag('General', 'Health and liveness probes')
    .addTag('Auth', 'User authentication, registration, OTP verification, and session management')
    .addTag('AI', 'AI chat completions, SSE streaming, transcription, and prompt enhancement')
    .addTag('Chat', 'Saved conversations, history search, and message feedback')
    .addTag('Projects', 'User projects and file attachments')
    .addTag('Billing', 'Pricing plans, Razorpay payments, and webhooks')
    .addTag('Uploads', 'File uploads and user media management')
    .addTag('Admin', 'System metrics, request logs, and admin media')
    .build();

  const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, swaggerDocument, {
    swaggerOptions: {
      persistAuthorization: true,
    },
    customSiteTitle: 'Ask Leo API Documentation',
  });
}
void bootstrap();
