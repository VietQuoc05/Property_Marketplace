import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { NotificationService } from '../notification/notification.service';
import { GamificationService } from '../gamification/gamification.service';
import {
  MODERATION_QUEUE,
  MODERATE_FORUM_POST_JOB,
  MODERATE_LISTING_JOB,
} from './ai-moderation.constants';
import {
  ModerateForumPostJobData,
  ModerateListingJobData,
} from './ai-moderation.interface';
import {
  ForumPostStatus,
  ListingStatus,
  NotificationType,
} from '@prisma/client';
import { sanitizeListingCreator } from '../user/utils/user-privacy.util';

@Injectable()
export class AiModerationService {
  private readonly logger = new Logger(AiModerationService.name);
  private static readonly VIOLATION_WINDOW_MS = 72 * 60 * 60 * 1000;
  private static readonly BAN_DURATION_MS = 72 * 60 * 60 * 1000;
  private static readonly MAX_VIOLATIONS_BEFORE_BAN = 3;

  constructor(
    @InjectQueue(MODERATION_QUEUE)
    private readonly moderationQueue: Queue<
      ModerateListingJobData | ModerateForumPostJobData
    >,
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationService: NotificationService,
    private readonly gamificationService: GamificationService,
  ) {}

  /**
   * Adds a listing to the BullMQ Redis moderation queue
   */
  async enqueueModeration(listingId: string) {
    this.logger.log(`Enqueueing moderation job for listing: ${listingId}`);
    return this.moderationQueue.add(
      MODERATE_LISTING_JOB,
      { listingId },
      {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 6000,
        },
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }

  /**
   * Adds a forum post to the BullMQ Upstash Redis moderation queue
   */
  async enqueueForumPostModeration(forumPostId: string) {
    this.logger.log(
      `Enqueueing forum post moderation job into Redis queue: ${forumPostId}`,
    );
    return this.moderationQueue.add(
      MODERATE_FORUM_POST_JOB,
      { forumPostId },
      {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 6000,
        },
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }

  /**
   * Resets a listing to PENDING_REVIEW and re-enqueues AI moderation in BullMQ
   */
  async retryListingModeration(listingId: string, userId?: string) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: { id: true, createdById: true, status: true },
    });

    if (!listing) {
      throw new NotFoundException(`Listing with ID ${listingId} not found`);
    }

    if (userId && listing.createdById !== userId) {
      throw new ForbiddenException(
        'Bạn không có quyền gửi duyệt lại tin đăng này',
      );
    }

    if (listing.status !== ListingStatus.PUBLISHED) {
      await this.prisma.listing.update({
        where: { id: listingId },
        data: { status: ListingStatus.PENDING_REVIEW },
      });

      this.realtimeService.emitListingModerated(listing.createdById, {
        listingId: listing.id,
        status: ListingStatus.PENDING_REVIEW,
        decision: 'PENDING',
        reasons: [],
      });
    }

    await this.enqueueModeration(listingId);

    return {
      success: true,
      listingId,
      status:
        listing.status === ListingStatus.PUBLISHED
          ? ListingStatus.PUBLISHED
          : ListingStatus.PENDING_REVIEW,
      message: `Đã gửi tin đăng vào hàng đợi AI kiểm duyệt lại`,
    };
  }

  /**
   * Resets a forum post to PENDING_REVIEW and re-enqueues AI moderation in BullMQ
   */
  async retryForumPostModeration(forumPostId: string, userId?: string) {
    const post = await this.prisma.forumPost.findUnique({
      where: { id: forumPostId },
      select: { id: true, userId: true, status: true },
    });

    if (!post) {
      throw new NotFoundException(`ForumPost with ID ${forumPostId} not found`);
    }

    if (userId && post.userId !== userId) {
      throw new ForbiddenException(
        'Bạn không có quyền gửi duyệt lại bài đăng này',
      );
    }

    if (post.status !== ForumPostStatus.PUBLISHED) {
      await this.prisma.forumPost.update({
        where: { id: forumPostId },
        data: { status: ForumPostStatus.PENDING_REVIEW },
      });

      this.realtimeService.emitForumPostModerated(post.userId, {
        forumPostId: post.id,
        status: ForumPostStatus.PENDING_REVIEW,
        decision: 'PENDING',
        reasons: [],
      });
    }

    await this.enqueueForumPostModeration(forumPostId);

    return {
      success: true,
      forumPostId,
      status:
        post.status === ForumPostStatus.PUBLISHED
          ? ForumPostStatus.PUBLISHED
          : ForumPostStatus.PENDING_REVIEW,
      message: `Đã gửi bài đăng nhu cầu vào hàng đợi AI kiểm duyệt lại`,
    };
  }

  /**
   * Retrieves the moderation status and history of a forum post
   */
  async getForumPostModerationResult(forumPostId: string) {
    const post = await this.prisma.forumPost.findUnique({
      where: { id: forumPostId },
      select: {
        id: true,
        status: true,
        title: true,
        moderation: true,
      },
    });

    if (!post) {
      throw new NotFoundException(`ForumPost with ID ${forumPostId} not found`);
    }

    return {
      forumPostId: post.id,
      status: post.status,
      title: post.title,
      moderation: post.moderation,
    };
  }

  /**
   * Retrieves the moderation status and history of a listing
   */
  async getModerationResult(listingId: string) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: {
        id: true,
        status: true,
        title: true,
        moderation: true,
      },
    });

    if (!listing) {
      throw new NotFoundException(`Listing with ID ${listingId} not found`);
    }

    return {
      listingId: listing.id,
      status: listing.status,
      title: listing.title,
      moderation: listing.moderation,
    };
  }

  /**
   * Manually approve a listing (e.g. by Admin or review)
   */
  async manualApprove(listingId: string) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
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

    if (!listing) {
      throw new NotFoundException(`Listing ${listingId} not found`);
    }

    const updated = await this.prisma.listing.update({
      where: { id: listingId },
      data: { status: ListingStatus.PUBLISHED },
    });

    await this.prisma.listingModeration.upsert({
      where: { listingId },
      create: {
        listingId,
        decision: 'APPROVE',
        confidence: 1.0,
        intent: 'RENT',
        titleDescriptionMatch: true,
        imagesMatch: true,
        communityViolation: false,
        reasons: ['Duyệt thủ công bởi Quản trị viên'],
        reviewedAt: new Date(),
      },
      update: {
        decision: 'APPROVE',
        confidence: 1.0,
        reasons: ['Duyệt thủ công bởi Quản trị viên'],
        reviewedAt: new Date(),
      },
    });

    this.realtimeService.emitNewListing(
      sanitizeListingCreator({
        ...listing,
        status: ListingStatus.PUBLISHED,
      }),
    );

    await this.notificationService.createNotification({
      userId: listing.createdById,
      type: NotificationType.LISTING_APPROVED,
      title: 'Tin đăng của bạn đã được duyệt thủ công! 🎉',
      content: `Tin đăng "${listing.title}" đã được ban quản trị Homers duyệt và hiển thị công khai.`,
      data: { listingId: listing.id, status: ListingStatus.PUBLISHED },
    });

    this.realtimeService.emitListingModerated(listing.createdById, {
      listingId: listing.id,
      status: ListingStatus.PUBLISHED,
      decision: 'APPROVE',
      reasons: [],
    });

    await this.gamificationService.awardDailyPostApproved(listing.createdById, {
      listingId: listing.id,
    });
    await this.gamificationService.syncSingleListingInteractionScore(
      listing.id,
    );

    return updated;
  }

  /**
   * Returns true if rejection reasons came from a temporary AI/system outage rather than user policy violation.
   */
  public isSystemModerationError(reasons?: string[]): boolean {
    if (!Array.isArray(reasons) || reasons.length === 0) return false;
    return reasons.some((r) => {
      const lower = String(r || '').toLowerCase();
      return (
        lower.includes('lỗi hệ thống') ||
        lower.includes('quá tải tạm thời') ||
        lower.includes('sự cố tạm thời') ||
        lower.includes('503') ||
        lower.includes('unavailable') ||
        lower.includes('high demand') ||
        lower.includes('chưa được cấu hình api key') ||
        lower.includes('không thể phân tích phản hồi')
      );
    });
  }

  /**
   * Records a listing moderation violation in the 72h rolling window.
   * If the user reaches >= 3 violations within 72h, locks listing creation for 72h.
   */
  async recordListingViolation(
    userId: string,
    listingId: string,
    reasons: string[] = [],
  ) {
    if (this.isSystemModerationError(reasons)) {
      return { skipped: true, reason: 'SYSTEM_AI_ERROR' };
    }

    const now = new Date();
    const windowStart = new Date(
      now.getTime() - AiModerationService.VIOLATION_WINDOW_MS,
    );

    // Avoid double-counting the same listing if retried within 72h
    const existingForListing = await this.prisma.listingViolation.findFirst({
      where: {
        userId,
        listingId,
        createdAt: { gte: windowStart },
      },
      select: { id: true },
    });

    if (!existingForListing) {
      await this.prisma.listingViolation.create({
        data: {
          userId,
          listingId,
          reasons,
        },
      });
    }

    // Deduct -1 professional score for listing moderation failure (deduped per listingId)
    await this.gamificationService.penalizeModerationViolation({
      userId,
      listingId,
      reasons,
    });

    const [recentViolationCount, currentUser] = await Promise.all([
      this.prisma.listingViolation.count({
        where: {
          userId,
          createdAt: { gte: windowStart },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { listingBannedUntil: true },
      }),
    ]);

    if (recentViolationCount >= AiModerationService.MAX_VIOLATIONS_BEFORE_BAN) {
      const wasAlreadyBanned = Boolean(
        currentUser?.listingBannedUntil &&
          currentUser.listingBannedUntil > now,
      );
      const bannedUntil = new Date(
        now.getTime() + AiModerationService.BAN_DURATION_MS,
      );

      await this.prisma.user.update({
        where: { id: userId },
        data: { listingBannedUntil: bannedUntil },
      });

      if (!wasAlreadyBanned) {
        await this.gamificationService.penalizePostingBan72h({
          userId,
          scope: 'LISTING',
          bannedUntil,
          listingId,
        });
      }

      const unlockTimeText = bannedUntil.toLocaleString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });

      await this.notificationService.createNotification({
        userId,
        type: NotificationType.LISTING_REJECTED,
        title: 'Tính năng đăng tin tạm thời bị khóa 72 giờ ⚠️',
        content: `Tài khoản của bạn đã có ${recentViolationCount} tin đăng vi phạm kiểm duyệt trong vòng 72 giờ. Tính năng đăng tin sẽ tạm khóa đến ${unlockTimeText}.`,
        data: {
          listingId,
          bannedUntil: bannedUntil.toISOString(),
          violationCount: recentViolationCount,
        },
      });

      this.logger.warn(
        `User ${userId} reached ${recentViolationCount} listing violations in 72h -> banned from creating listings until ${bannedUntil.toISOString()}`,
      );

      return {
        violationCount72h: recentViolationCount,
        isBanned: true,
        bannedUntil,
      };
    }

    return {
      violationCount72h: recentViolationCount,
      isBanned: false,
      bannedUntil: null,
    };
  }

  /**
   * Records a forum post moderation violation in the 72h rolling window.
   * If the user reaches >= 3 violations within 72h, locks forum posting for 72h.
   */
  async recordForumViolation(
    userId: string,
    forumPostId: string,
    reasons: string[] = [],
  ) {
    if (this.isSystemModerationError(reasons)) {
      return { skipped: true, reason: 'SYSTEM_AI_ERROR' };
    }

    const now = new Date();
    const windowStart = new Date(
      now.getTime() - AiModerationService.VIOLATION_WINDOW_MS,
    );

    // Avoid double-counting the same forum post if retried within 72h
    const existingForPost = await this.prisma.forumViolation.findFirst({
      where: {
        userId,
        forumPostId,
        createdAt: { gte: windowStart },
      },
      select: { id: true },
    });

    if (!existingForPost) {
      await this.prisma.forumViolation.create({
        data: {
          userId,
          forumPostId,
          reasons,
        },
      });
    }

    // Deduct -1 professional score for forum moderation failure (deduped per forumPostId)
    await this.gamificationService.penalizeModerationViolation({
      userId,
      forumPostId,
      reasons,
    });

    const [recentViolationCount, currentUser] = await Promise.all([
      this.prisma.forumViolation.count({
        where: {
          userId,
          createdAt: { gte: windowStart },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { forumBannedUntil: true },
      }),
    ]);

    if (recentViolationCount >= AiModerationService.MAX_VIOLATIONS_BEFORE_BAN) {
      const wasAlreadyBanned = Boolean(
        currentUser?.forumBannedUntil && currentUser.forumBannedUntil > now,
      );
      const bannedUntil = new Date(
        now.getTime() + AiModerationService.BAN_DURATION_MS,
      );

      await this.prisma.user.update({
        where: { id: userId },
        data: { forumBannedUntil: bannedUntil },
      });

      if (!wasAlreadyBanned) {
        await this.gamificationService.penalizePostingBan72h({
          userId,
          scope: 'FORUM',
          bannedUntil,
          forumPostId,
        });
      }

      const unlockTimeText = bannedUntil.toLocaleString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });

      await this.notificationService.createNotification({
        userId,
        type: NotificationType.FORUM_POST_REJECTED,
        title: 'Tính năng đăng tin diễn đàn tạm thời bị khóa 72 giờ ⚠️',
        content: `Tài khoản của bạn đã có ${recentViolationCount} bài đăng diễn đàn vi phạm kiểm duyệt trong vòng 72 giờ. Tính năng đăng tin trên diễn đàn sẽ tạm khóa đến ${unlockTimeText}.`,
        data: {
          forumPostId,
          bannedUntil: bannedUntil.toISOString(),
          violationCount: recentViolationCount,
        },
      });

      this.logger.warn(
        `User ${userId} reached ${recentViolationCount} forum violations in 72h -> banned from forum posting until ${bannedUntil.toISOString()}`,
      );

      return {
        violationCount72h: recentViolationCount,
        isBanned: true,
        bannedUntil,
      };
    }

    return {
      violationCount72h: recentViolationCount,
      isBanned: false,
      bannedUntil: null,
    };
  }

  /**
   * Manually reject a listing (e.g. by Admin)
   */
  async manualReject(listingId: string, reasons: string[] = []) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
    });

    if (!listing) {
      throw new NotFoundException(`Listing ${listingId} not found`);
    }

    const updated = await this.prisma.listing.update({
      where: { id: listingId },
      data: { status: ListingStatus.REJECTED },
    });

    await this.prisma.listingModeration.upsert({
      where: { listingId },
      create: {
        listingId,
        decision: 'REJECT',
        confidence: 1.0,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        imagesMatch: false,
        communityViolation: false,
        reasons:
          reasons.length > 0
            ? reasons
            : ['Từ chối thủ công bởi Quản trị viên'],
        reviewedAt: new Date(),
      },
      update: {
        decision: 'REJECT',
        confidence: 1.0,
        reasons:
          reasons.length > 0
            ? reasons
            : ['Từ chối thủ công bởi Quản trị viên'],
        reviewedAt: new Date(),
      },
    });

    await this.notificationService.createNotification({
      userId: listing.createdById,
      type: NotificationType.LISTING_REJECTED,
      title: 'Tin đăng của bạn bị từ chối ⚠️',
      content: `Tin đăng "${listing.title}" đã bị từ chối: ${reasons.join('; ')}`,
      data: { listingId: listing.id, status: ListingStatus.REJECTED, reasons },
    });

    this.realtimeService.emitListingModerated(listing.createdById, {
      listingId: listing.id,
      status: ListingStatus.REJECTED,
      decision: 'REJECT',
      reasons,
    });

    await this.recordListingViolation(
      listing.createdById,
      listing.id,
      reasons.length > 0 ? reasons : ['Từ chối thủ công bởi Quản trị viên'],
    );

    return updated;
  }
}
