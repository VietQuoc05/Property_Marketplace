import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { NotificationService } from '../notification/notification.service';
import { GeminiService } from './gemini.service';
import { AiModerationService } from './ai-moderation.service';
import { GamificationService } from '../gamification/gamification.service';
import {
  MODERATE_FORUM_POST_JOB,
  MODERATION_QUEUE,
} from './ai-moderation.constants';
import {
  ForumModerationResult,
  ModerateForumPostJobData,
  ModerateListingJobData,
  ModerationResult,
} from './ai-moderation.interface';
import {
  ForumPostStatus,
  ListingStatus,
  NotificationType,
} from '@prisma/client';
import {
  sanitizeListingCreator,
  sanitizePublicUser,
} from '../user/utils/user-privacy.util';

/**
 * Shared BullMQ Worker on Upstash Redis processing both:
 * 1. Listing moderation jobs (multimodal: title + description + images)
 * 2. Forum post moderation jobs (text-only: title + description)
 *
 * Sharing a single queue & worker avoids opening duplicate Redis blocking connections on Upstash.
 */
@Processor(MODERATION_QUEUE, {
  drainDelay: 120,
  stalledInterval: 600_000,
  lockDuration: 120_000,
  maxStalledCount: 1,
})
export class ListingModerationProcessor extends WorkerHost {
  private readonly logger = new Logger(ListingModerationProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly geminiService: GeminiService,
    private readonly moderationService: AiModerationService,
    private readonly gamificationService: GamificationService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationService: NotificationService,
  ) {
    super();
  }

  async process(
    job: Job<ModerateListingJobData | ModerateForumPostJobData>,
  ): Promise<any> {
    if (
      job.name === MODERATE_FORUM_POST_JOB ||
      'forumPostId' in (job.data as any)
    ) {
      return this.processForumPost(job as Job<ModerateForumPostJobData>);
    }

    return this.processListing(job as Job<ModerateListingJobData>);
  }

  private async processForumPost(
    job: Job<ModerateForumPostJobData>,
  ): Promise<any> {
    const { forumPostId } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting text-only AI moderation for forum post ${forumPostId}`,
    );

    const forumPost = await this.prisma.forumPost.findUnique({
      where: { id: forumPostId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
            email: true,
            phone: true,
            hidePhone: true,
            hideEmail: true,
          },
        },
        city: { select: { id: true, name: true } },
        district: { select: { id: true, name: true } },
        ward: { select: { id: true, name: true } },
      },
    });

    if (!forumPost) {
      this.logger.warn(
        `[Job ${job.id}] ForumPost ${forumPostId} not found, skipping.`,
      );
      return { skipped: true, reason: 'FORUM_POST_NOT_FOUND' };
    }

    const maxAttempts = job.opts.attempts ?? 1;
    const currentAttempt = job.attemptsMade + 1;
    const isFinalAttempt = currentAttempt >= maxAttempts;

    let result: ForumModerationResult;
    let isTransientFailure = false;
    try {
      result = await this.geminiService.moderateForumPost({
        id: forumPost.id,
        title: forumPost.title,
        description: forumPost.detail,
        needType: forumPost.needType,
        needSaleType: forumPost.needSaleType,
      });
    } catch (err: any) {
      if (!isFinalAttempt) {
        this.logger.warn(
          `[Job ${job.id}] Transient AI error for forum post ${forumPostId} (attempt ${currentAttempt}/${maxAttempts}). Keeping status PENDING_REVIEW and scheduling BullMQ retry: ${err?.message || err}`,
        );
        throw err;
      }

      isTransientFailure = true;
      this.logger.error(
        `[Job ${job.id}] Exhausted all ${maxAttempts} BullMQ attempts for forum post ${forumPostId}: ${err?.message || err}`,
      );
      result = {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        communityViolation: false,
        reasons: [
          'Hệ thống AI kiểm duyệt đang quá tải tạm thời. Vui lòng bấm "Gửi duyệt lại" sau ít phút.',
        ],
      };
    }

    this.logger.log(
      `[Job ${job.id}] ForumPost moderation result for ${forumPostId}: decision=${result.decision}, confidence=${result.confidence}, reasons=${JSON.stringify(result.reasons)}`,
    );

    const moderationRecord = await this.prisma.forumPostModeration.upsert({
      where: { forumPostId: forumPost.id },
      create: {
        forumPostId: forumPost.id,
        decision: result.decision,
        confidence: result.confidence,
        intent: result.intent,
        titleDescriptionMatch: result.titleDescriptionMatch,
        communityViolation: result.communityViolation,
        reasons: result.reasons,
        rawResponse: result as any,
        reviewedAt: new Date(),
      },
      update: {
        decision: result.decision,
        confidence: result.confidence,
        intent: result.intent,
        titleDescriptionMatch: result.titleDescriptionMatch,
        communityViolation: result.communityViolation,
        reasons: result.reasons,
        rawResponse: result as any,
        reviewedAt: new Date(),
      },
    });

    let newStatus: ForumPostStatus = ForumPostStatus.PENDING_REVIEW;

    if (result.decision === 'APPROVE') {
      newStatus = ForumPostStatus.PUBLISHED;

      const updatedPost = await this.prisma.forumPost.update({
        where: { id: forumPost.id },
        data: { status: newStatus },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
              email: true,
              phone: true,
              hidePhone: true,
              hideEmail: true,
            },
          },
          city: { select: { id: true, name: true } },
          district: { select: { id: true, name: true } },
          ward: { select: { id: true, name: true } },
          moderation: true,
        },
      });

      // Start 24h forum posting cooldown only when a post is actually PUBLISHED
      await this.prisma.user.update({
        where: { id: forumPost.userId },
        data: { lastForumPostAt: new Date() },
      });

      // Award +1 daily post score if this is the user's first approved post today
      await this.gamificationService.awardDailyPostApproved(forumPost.userId, {
        forumPostId: forumPost.id,
      });

      this.realtimeService.emitNewForumPost({
        ...updatedPost,
        user: sanitizePublicUser(updatedPost.user),
      });

      await this.notificationService.createNotification({
        userId: forumPost.userId,
        type: NotificationType.FORUM_POST_APPROVED,
        title: 'Bài đăng nhu cầu của bạn đã được duyệt! 🎉',
        content: `Bài đăng "${forumPost.title}" đã được AI kiểm duyệt thành công và đang hiển thị công khai trên mục Nhu cầu.`,
        data: {
          forumPostId: forumPost.id,
          status: newStatus,
        },
      });
    } else {
      newStatus = ForumPostStatus.REJECTED;

      await this.prisma.forumPost.update({
        where: { id: forumPost.id },
        data: { status: newStatus },
      });

      const reasonText =
        result.reasons && result.reasons.length > 0
          ? result.reasons.join('; ')
          : 'Nội dung bài đăng không phù hợp với tiêu chuẩn cộng đồng Homers.';

      await this.notificationService.createNotification({
        userId: forumPost.userId,
        type: NotificationType.FORUM_POST_REJECTED,
        title: 'Bài đăng nhu cầu không được duyệt ⚠️',
        content: `Bài đăng "${forumPost.title}" bị từ chối do: ${reasonText}`,
        data: {
          forumPostId: forumPost.id,
          status: newStatus,
          reasons: result.reasons,
        },
      });

      // Record genuine forum violation (3 violations within 72h -> 72h forum posting ban)
      if (!isTransientFailure) {
        await this.moderationService.recordForumViolation(
          forumPost.userId,
          forumPost.id,
          result.reasons,
        );
      }
    }

    this.realtimeService.emitForumPostModerated(forumPost.userId, {
      forumPostId: forumPost.id,
      status: newStatus,
      decision: moderationRecord.decision,
      reasons: result.reasons,
    });

    return {
      forumPostId: forumPost.id,
      decision: result.decision,
      status: newStatus,
    };
  }

  private async processListing(
    job: Job<ModerateListingJobData>,
  ): Promise<any> {
    const { listingId } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting moderation for listing ${listingId}`,
    );

    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      include: {
        images: { orderBy: { createdAt: 'asc' } },
        createdBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
        city: true,
        district: true,
        ward: true,
      },
    });

    if (!listing) {
      this.logger.warn(
        `[Job ${job.id}] Listing ${listingId} not found, skipping.`,
      );
      return { skipped: true, reason: 'LISTING_NOT_FOUND' };
    }

    const maxAttempts = job.opts.attempts ?? 1;
    const currentAttempt = job.attemptsMade + 1;
    const isFinalAttempt = currentAttempt >= maxAttempts;

    // Call Gemini for content moderation (rethrows transient 503/429 errors to BullMQ until final attempt)
    let result: ModerationResult;
    let isTransientFailure = false;
    try {
      result = await this.geminiService.moderateListing({
        id: listing.id,
        title: listing.title,
        description: listing.description,
        listingType: listing.listingType,
        saleType: listing.saleType,
        imageUrls: listing.images.map((img) => img.imageUrl),
      });
    } catch (err: any) {
      if (!isFinalAttempt) {
        this.logger.warn(
          `[Job ${job.id}] Transient AI error for listing ${listingId} (attempt ${currentAttempt}/${maxAttempts}). Keeping status PENDING_REVIEW and scheduling BullMQ retry: ${err?.message || err}`,
        );
        throw err;
      }

      isTransientFailure = true;
      this.logger.error(
        `[Job ${job.id}] Exhausted all ${maxAttempts} BullMQ attempts for listing ${listingId}: ${err?.message || err}`,
      );
      result = {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        imagesMatch: false,
        communityViolation: false,
        reasons: [
          'Hệ thống AI kiểm duyệt đang quá tải tạm thời. Vui lòng bấm "Gửi duyệt lại" trong mục Tin của tôi sau ít phút.',
        ],
      };
    }

    this.logger.log(
      `[Job ${job.id}] Moderation result for ${listingId}: decision=${result.decision}, confidence=${result.confidence}, reasons=${JSON.stringify(result.reasons)}`,
    );

    // Save moderation record in database
    await this.prisma.listingModeration.upsert({
      where: { listingId: listing.id },
      create: {
        listingId: listing.id,
        decision: result.decision,
        confidence: result.confidence,
        intent: result.intent,
        titleDescriptionMatch: result.titleDescriptionMatch,
        imagesMatch: result.imagesMatch,
        communityViolation: result.communityViolation,
        reasons: result.reasons,
        rawResponse: result as any,
        reviewedAt: new Date(),
      },
      update: {
        decision: result.decision,
        confidence: result.confidence,
        intent: result.intent,
        titleDescriptionMatch: result.titleDescriptionMatch,
        imagesMatch: result.imagesMatch,
        communityViolation: result.communityViolation,
        reasons: result.reasons,
        rawResponse: result as any,
        reviewedAt: new Date(),
      },
    });

    let newStatus: ListingStatus = ListingStatus.PENDING_REVIEW;

    if (result.decision === 'APPROVE') {
      newStatus = ListingStatus.PUBLISHED;

      const updatedListing = await this.prisma.listing.update({
        where: { id: listing.id },
        data: { status: newStatus },
        include: {
          images: { orderBy: { createdAt: 'asc' } },
          createdBy: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
              email: true,
              phone: true,
              hidePhone: true,
              hideEmail: true,
            },
          },
          city: true,
          district: true,
          ward: true,
        },
      });

      // Award +1 daily post score (first approved post of the day) & sync listing interactionScore
      await this.gamificationService.awardDailyPostApproved(
        listing.createdById,
        { listingId: listing.id },
      );
      await this.gamificationService.syncSingleListingInteractionScore(
        listing.id,
      );

      // Emit new listing to feed & all active clients (with creator privacy sanitized)
      this.realtimeService.emitNewListing(
        sanitizeListingCreator(updatedListing),
      );

      // Send approved notification to the owner
      await this.notificationService.createNotification({
        userId: listing.createdById,
        type: NotificationType.LISTING_APPROVED,
        title: 'Tin đăng của bạn đã được duyệt thành công! 🎉',
        content: `Tin đăng "${listing.title}" đã được kiểm duyệt tự động và đang hiển thị công khai trên Homers.`,
        data: {
          listingId: listing.id,
          status: newStatus,
        },
      });
    } else {
      newStatus = ListingStatus.REJECTED;

      await this.prisma.listing.update({
        where: { id: listing.id },
        data: { status: newStatus },
      });

      const reasonText =
        result.reasons && result.reasons.length > 0
          ? result.reasons.join('; ')
          : 'Nội dung hoặc hình ảnh không phù hợp với tiêu chuẩn Homers Property.';

      // Send rejection notification to the owner
      await this.notificationService.createNotification({
        userId: listing.createdById,
        type: NotificationType.LISTING_REJECTED,
        title: 'Tin đăng của bạn không được duyệt ⚠️',
        content: `Tin đăng "${listing.title}" bị từ chối do: ${reasonText}`,
        data: {
          listingId: listing.id,
          status: newStatus,
          reasons: result.reasons,
        },
      });

      // Record genuine policy violation (3 violations within 72h -> 72h listing ban)
      if (!isTransientFailure) {
        await this.moderationService.recordListingViolation(
          listing.createdById,
          listing.id,
          result.reasons,
        );
      }
    }

    // Emit realtime status update to the author and subscribers
    this.realtimeService.emitListingModerated(listing.createdById, {
      listingId: listing.id,
      status: newStatus,
      decision: result.decision,
      reasons: result.reasons,
    });

    return {
      listingId: listing.id,
      decision: result.decision,
      status: newStatus,
    };
  }
}
