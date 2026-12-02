import { Module } from '@nestjs/common';

import { ListingContactRequestController } from './listing-contact-request.controller';
import { ListingContactRequestService } from './listing-contact-request.service';
import { NotificationModule } from '../notification/notification.module';

@Module({
  imports: [NotificationModule],
  controllers: [ListingContactRequestController],
  providers: [ListingContactRequestService],
  exports: [ListingContactRequestService],
})
export class ListingContactRequestModule {}
