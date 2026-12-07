import { Module } from '@nestjs/common';
import { UploadsController } from './uploads.controller.js';
import { AttachmentsService } from './attachments.service.js';
import { StorageService } from './storage.service.js';

@Module({
  controllers: [UploadsController],
  providers: [AttachmentsService, StorageService],
  exports: [AttachmentsService, StorageService],
})
export class UploadsModule {}
