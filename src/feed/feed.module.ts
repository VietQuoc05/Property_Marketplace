import { Module } from '@nestjs/common';

import { FeedController } from './feed.controller';
import { FeedService } from './feed.service';
import { FeedCacheService } from './feed-cache.service';

@Module({
  controllers: [FeedController],
  providers: [FeedService, FeedCacheService],
  exports: [FeedService, FeedCacheService],
})
export class FeedModule {}
