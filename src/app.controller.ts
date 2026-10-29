import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service.js';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  // Readiness: the API and its database are working (503 when the database is unreachable)
  @Get('health')
  async getHealth() {
    return await this.appService.getHealth();
  }

  // Liveness: the Node process is up and answering. Used by the Docker health check, so a
  // database or DNS outage shows up as /health 503 instead of a "dead" container
  @Get('live')
  getLive() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }
}
