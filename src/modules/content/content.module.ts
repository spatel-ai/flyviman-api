import { Module } from '@nestjs/common';
import {
  AdminBannersController,
  AdminFaqsController,
  AdminOffersController,
  AdminPoliciesController,
} from './admin-content.controller.js';
import { AdminContentService } from './admin-content.service.js';
import { DocumentsModule } from '../documents/documents.module.js';
import { StorageModule } from '../../integrations/storage/storage.module.js';
import { ContentController } from './content.controller.js';
import { ContentService } from './content.service.js';

@Module({
  imports: [DocumentsModule, StorageModule],
  controllers: [
    ContentController,
    AdminBannersController,
    AdminFaqsController,
    AdminOffersController,
    AdminPoliciesController,
  ],
  providers: [ContentService, AdminContentService],
  exports: [ContentService],
})
export class ContentModule {}
