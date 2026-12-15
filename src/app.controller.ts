import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service.js';

@ApiTags('General')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @ApiOperation({ summary: 'Default greeting endpoint' })
  @ApiResponse({ status: 200, description: 'Welcome greeting message' })
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  // Readiness: the API and its database are working (503 when the database is unreachable)
  @ApiOperation({ summary: 'Readiness health probe (checks database connection)' })
  @ApiResponse({ status: 200, description: 'Database and service are healthy' })
  @ApiResponse({ status: 503, description: 'Database is unreachable' })
  @Get('health')
  async getHealth() {
    return await this.appService.getHealth();
  }

  // Liveness: the Node process is up and answering. Used by the Docker health check, so a
  // database or DNS outage shows up as /health 503 instead of a "dead" container
  @ApiOperation({ summary: 'Liveness probe (Docker container healthcheck)' })
  @ApiResponse({ status: 200, description: 'Node process is live and responsive' })
  @Get('live')
  getLive() {
    // The commit this image was built from (GIT_SHA, set by CI): the "Wait for production" job in
    // GitHub Actions reads it to show when the server has pulled a new image
    return { status: 'ok', timestamp: new Date().toISOString(), revision: (process.env.GIT_SHA || 'unknown').slice(0, 7) };
  }
}
