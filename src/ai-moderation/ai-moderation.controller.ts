import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { AiModerationService } from './ai-moderation.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@ApiTags('Moderation')
@Controller('moderation')
export class AiModerationController {
  constructor(private readonly moderationService: AiModerationService) {}

  @Get('forum/:forumPostId')
  @ApiOperation({ summary: 'Get AI moderation status and results for a forum post' })
  async getForumPostStatus(@Param('forumPostId') forumPostId: string) {
    return this.moderationService.getForumPostModerationResult(forumPostId);
  }

  @Post('forum/:forumPostId/retry')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Re-trigger AI moderation for a forum post' })
  async retryForumPostModeration(
    @Param('forumPostId') forumPostId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.moderationService.retryForumPostModeration(forumPostId, userId);
  }

  @Get(':listingId')
  @ApiOperation({ summary: 'Get AI moderation status and results for a listing' })
  async getStatus(@Param('listingId') listingId: string) {
    return this.moderationService.getModerationResult(listingId);
  }

  @Post(':listingId/retry')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Re-trigger AI moderation for a listing' })
  async retryModeration(
    @Param('listingId') listingId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.moderationService.retryListingModeration(listingId, userId);
  }

  @Post(':listingId/manual-approve')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Manually approve a listing' })
  async manualApprove(@Param('listingId') listingId: string) {
    return this.moderationService.manualApprove(listingId);
  }

  @Post(':listingId/manual-reject')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Manually reject a listing with reasons' })
  async manualReject(
    @Param('listingId') listingId: string,
    @Body('reasons') reasons?: string[],
  ) {
    return this.moderationService.manualReject(listingId, reasons || []);
  }
}
