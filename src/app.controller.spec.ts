import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { PrismaService } from './prisma/prisma.service.js';

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        {
          provide: PrismaService,
          useValue: {
            $queryRaw: vi.fn().mockResolvedValue([{ 1: 1 }]),
          },
        },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return service running message', () => {
      expect(appController.getHello()).toBe('Ask Leo API is running!');
    });

    it('should return health check status', async () => {
      const health = await appController.getHealth();
      expect(health.status).toBe('ok');
      expect(health.database).toBe('connected');
    });

    it('should report the process alive without touching the database', () => {
      expect(appController.getLive().status).toBe('ok');
    });

    it('reports the commit the image was built from (short), or "unknown" outside CI images', () => {
      const before = process.env.GIT_SHA;
      try {
        process.env.GIT_SHA = '214c614cfd52c3334a6244028d8cf1ba979856be';
        expect(appController.getLive().revision).toBe('214c614');
        delete process.env.GIT_SHA;
        expect(appController.getLive().revision).toBe('unknown');
      } finally {
        if (before === undefined) delete process.env.GIT_SHA;
        else process.env.GIT_SHA = before;
      }
    });
  });
});
