import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';
import { UploadsModule } from '../uploads/uploads.module.js';
import { VideosModule } from '../videos/videos.module.js';

@Module({
  imports: [UploadsModule, VideosModule],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
