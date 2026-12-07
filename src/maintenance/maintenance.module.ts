import { Module } from '@nestjs/common';
import { UploadsModule } from '../uploads/uploads.module.js';
import { VideosModule } from '../videos/videos.module.js';
import { MaintenanceService } from './maintenance.service.js';

/** Background housekeeping (PrismaModule and QuotaModule are global). */
@Module({
  imports: [VideosModule, UploadsModule],
  providers: [MaintenanceService],
  exports: [MaintenanceService],
})
export class MaintenanceModule {}
