import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, ProfessionalScoreEventType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GamificationService {
  private readonly logger = new Logger(GamificationService.name);

  public static readonly DAILY_POST_REWARD = 1;
  public static readonly DAILY_POST_MAX_PER_DAY = 1;
  public static readonly CONTACT_REPLY_REWARD = 1;
  public static readonly CONTACT_REPLY_MAX_PER_DAY = 3;
  public static readonly VIOLATION_PENALTY = -1;
  public static readonly BAN_72H_PENALTY = -5;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Formats date as YYYY-MM-DD in Vietnam timezone (Asia/Ho_Chi_Minh, UTC+7)
   * so daily quests reset cleanly at 00:00 Vietnam time.
   */
  public getVietnamDayKey(date: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }

  public getProfessionalTier(score: number): {
    label: string;
    code: 'GRAY' | 'YELLOW' | 'ORANGE' | 'PURPLE' | 'DEEP_BLUE' | 'NEON_CYAN';
  } {
    if (score >= 200) {
      return { label: 'Huyền thoại 200+', code: 'NEON_CYAN' };
    }
    if (score >= 100) {
      return { label: 'Chuyên gia 100+', code: 'DEEP_BLUE' };
    }
    if (score >= 30) {
      return { label: 'Uy tín cao 30+', code: 'PURPLE' };
    }
    if (score >= 10) {
      return { label: 'Chuyên nghiệp 10+', code: 'ORANGE' };
    }
    if (score >= 3) {
      return { label: 'Tích cực 3+', code: 'YELLOW' };
    }
    return { label: 'Khởi đầu (<3)', code: 'GRAY' };
  }

  /**
   * Recomputes Listing.interactionScore for all listings created by a user:
   * interactionScore = (interests * 2) + (contactRequests * 3) + user.professionalScore
   */
  async syncUserListingsInteractionScore(userId: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`
        UPDATE "Listing" l
        SET "interactionScore" =
          COALESCE((SELECT COUNT(*)::INTEGER FROM "ListingInterest" li WHERE li."listingId" = l."id"), 0) * 2
          + COALESCE((SELECT COUNT(*)::INTEGER FROM "ListingContactRequest" cr WHERE cr."listingId" = l."id"), 0) * 3
          + COALESCE((SELECT u."professionalScore" FROM "User" u WHERE u."id" = l."createdById"), 0)
        WHERE l."createdById" = ${userId}
      `;
    } catch (err) {
      this.logger.warn(
        `Failed to sync interactionScore for user ${userId}: ${err}`,
      );
    }
  }

  /**
   * Recomputes Listing.interactionScore for a single listing.
   */
  async syncSingleListingInteractionScore(listingId: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`
        UPDATE "Listing" l
        SET "interactionScore" =
          COALESCE((SELECT COUNT(*)::INTEGER FROM "ListingInterest" li WHERE li."listingId" = l."id"), 0) * 2
          + COALESCE((SELECT COUNT(*)::INTEGER FROM "ListingContactRequest" cr WHERE cr."listingId" = l."id"), 0) * 3
          + COALESCE((SELECT u."professionalScore" FROM "User" u WHERE u."id" = l."createdById"), 0)
        WHERE l."id" = ${listingId}
      `;
    } catch (err) {
      this.logger.warn(
        `Failed to sync interactionScore for listing ${listingId}: ${err}`,
      );
    }
  }

  private async applyScoreEvent(params: {
    userId: string;
    type: ProfessionalScoreEventType;
    pointsDelta: number;
    reason: string;
    dedupeKey?: string;
    listingId?: string;
    forumPostId?: string;
    targetUserId?: string;
    dailyCap?: number;
  }): Promise<{
    applied: boolean;
    pointsDelta: number;
    professionalScore?: number;
    skipReason?: string;
  }> {
    const dayKey = this.getVietnamDayKey();

    if (params.dedupeKey) {
      const existing = await this.prisma.professionalScoreLog.findUnique({
        where: { dedupeKey: params.dedupeKey },
        select: { id: true },
      });
      if (existing) {
        return {
          applied: false,
          pointsDelta: 0,
          skipReason: 'DUPLICATE_EVENT',
        };
      }
    }

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        if (params.dailyCap != null) {
          const todayCount = await tx.professionalScoreLog.count({
            where: {
              userId: params.userId,
              dayKey,
              type: params.type,
            },
          });
          if (todayCount >= params.dailyCap) {
            return {
              applied: false as const,
              pointsDelta: 0,
              skipReason: 'DAILY_CAP_REACHED',
            };
          }
        }

        const updatedUser = await tx.user.update({
          where: { id: params.userId },
          data: {
            professionalScore: { increment: params.pointsDelta },
          },
          select: { professionalScore: true },
        });

        await tx.professionalScoreLog.create({
          data: {
            userId: params.userId,
            type: params.type,
            pointsDelta: params.pointsDelta,
            scoreAfter: updatedUser.professionalScore,
            dayKey,
            dedupeKey: params.dedupeKey || null,
            reason: params.reason,
            listingId: params.listingId || null,
            forumPostId: params.forumPostId || null,
            targetUserId: params.targetUserId || null,
          },
        });

        return {
          applied: true as const,
          pointsDelta: params.pointsDelta,
          professionalScore: updatedUser.professionalScore,
        };
      });

      if (txResult.applied) {
        await this.syncUserListingsInteractionScore(params.userId);
      }

      return txResult;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return {
          applied: false,
          pointsDelta: 0,
          skipReason: 'DUPLICATE_EVENT',
        };
      }
      this.logger.error(
        `Failed to apply score event (${params.type}) for user ${params.userId}`,
        err,
      );
      return {
        applied: false,
        pointsDelta: 0,
        skipReason: 'ERROR',
      };
    }
  }

  /**
   * +1 point for the FIRST successful (approved) property Listing of the day.
   * Forum posts do NOT award points.
   */
  async awardDailyPostApproved(userId: string, ref: { listingId: string }) {
    if (!ref?.listingId) {
      return { applied: false, pointsDelta: 0, skipReason: 'NOT_A_LISTING' };
    }
    const dayKey = this.getVietnamDayKey();
    const dedupeKey = `DAILY_POST:${userId}:${dayKey}`;

    return this.applyScoreEvent({
      userId,
      type: ProfessionalScoreEventType.DAILY_POST_APPROVED,
      pointsDelta: GamificationService.DAILY_POST_REWARD,
      reason: 'Đăng tin bất động sản hợp lệ trong ngày',
      dedupeKey,
      listingId: ref.listingId,
      dailyCap: GamificationService.DAILY_POST_MAX_PER_DAY,
    });
  }

  /**
   * +1 point when User B (owner of Listing C) messages User A (who submitted a contact request on Listing C)
   * with Listing C attached.
   * - Never awarded more than once for the same (User B, Listing C, User A) tuple.
   * - Max +3 points/day for this quest.
   */
  async awardContactRequestReply(params: {
    senderId: string;
    recipientUserIds: string[];
    listingId?: string | null;
  }) {
    const { senderId, recipientUserIds, listingId } = params;
    if (!listingId || !recipientUserIds || recipientUserIds.length === 0) {
      return { applied: false, pointsDelta: 0, skipReason: 'NO_LISTING' };
    }

    const targets = Array.from(
      new Set(recipientUserIds.filter((uid) => uid && uid !== senderId)),
    );
    if (targets.length === 0) {
      return { applied: false, pointsDelta: 0, skipReason: 'SELF_CHAT' };
    }

    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: { id: true, title: true, createdById: true },
    });

    // Only award if sender is the owner of the attached listing
    if (!listing || listing.createdById !== senderId) {
      return { applied: false, pointsDelta: 0, skipReason: 'NOT_LISTING_OWNER' };
    }

    for (const targetUserId of targets) {
      const contactRequest =
        await this.prisma.listingContactRequest.findUnique({
          where: {
            listingId_userId: {
              listingId: listing.id,
              userId: targetUserId,
            },
          },
          select: { id: true },
        });

      if (!contactRequest) {
        continue;
      }

      const dedupeKey = `CONTACT_REPLY:${senderId}:${listing.id}:${targetUserId}`;
      const res = await this.applyScoreEvent({
        userId: senderId,
        type: ProfessionalScoreEventType.CONTACT_REQUEST_REPLY,
        pointsDelta: GamificationService.CONTACT_REPLY_REWARD,
        reason: `Phản hồi yêu cầu liên hệ tin "${listing.title}"`,
        dedupeKey,
        listingId: listing.id,
        targetUserId,
        dailyCap: GamificationService.CONTACT_REPLY_MAX_PER_DAY,
      });

      if (res.applied || res.skipReason === 'DAILY_CAP_REACHED') {
        return res;
      }
    }

    return { applied: false, pointsDelta: 0, skipReason: 'NO_MATCHING_REQUEST' };
  }

  /**
   * -1 point when a user's listing or forum post fails moderation (genuine violation).
   */
  async penalizeModerationViolation(params: {
    userId: string;
    listingId?: string;
    forumPostId?: string;
  }) {
    const dedupeKey = params.listingId
      ? `VIOLATION:LISTING:${params.listingId}`
      : params.forumPostId
        ? `VIOLATION:FORUM:${params.forumPostId}`
        : undefined;

    const reason = params.listingId
      ? 'Tin đăng bất động sản không vượt qua kiểm duyệt'
      : 'Bài đăng cộng đồng không vượt qua kiểm duyệt';

    return this.applyScoreEvent({
      userId: params.userId,
      type: ProfessionalScoreEventType.MODERATION_VIOLATION,
      pointsDelta: GamificationService.VIOLATION_PENALTY,
      reason,
      dedupeKey,
      listingId: params.listingId,
      forumPostId: params.forumPostId,
    });
  }

  /**
   * -5 points when a user triggers a 72h posting ban (3 violations in 72h) on either Listing or Forum.
   */
  async penalizePostingBan72h(params: {
    userId: string;
    scope: 'LISTING' | 'FORUM';
    bannedUntil: Date;
    listingId?: string;
    forumPostId?: string;
  }) {
    const dedupeKey = `BAN72H:${params.scope}:${params.userId}:${params.bannedUntil.toISOString()}`;
    const reason =
      params.scope === 'LISTING'
        ? 'Bị khóa tính năng đăng tin bất động sản 72 giờ'
        : 'Bị khóa tính năng đăng bài cộng đồng 72 giờ';

    return this.applyScoreEvent({
      userId: params.userId,
      type: ProfessionalScoreEventType.POSTING_BAN_72H,
      pointsDelta: GamificationService.BAN_72H_PENALTY,
      reason,
      dedupeKey,
      listingId: params.listingId,
      forumPostId: params.forumPostId,
    });
  }

  /**
   * Returns current professionalScore, daily quest progress, penalty rules, and recent score history.
   */
  async getDailyTasksOverview(userId: string) {
    const dayKey = this.getVietnamDayKey();

    const [user, todayLogs, recentLogs] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, professionalScore: true },
      }),
      this.prisma.professionalScoreLog.findMany({
        where: {
          userId,
          dayKey,
        },
      }),
      this.prisma.professionalScoreLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          id: true,
          type: true,
          pointsDelta: true,
          scoreAfter: true,
          reason: true,
          createdAt: true,
        },
      }),
    ]);

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    const dailyPostCount = todayLogs.filter(
      (l) => l.type === ProfessionalScoreEventType.DAILY_POST_APPROVED,
    ).length;
    const contactReplyCount = todayLogs.filter(
      (l) => l.type === ProfessionalScoreEventType.CONTACT_REQUEST_REPLY,
    ).length;

    const clampedDailyPost = Math.min(
      dailyPostCount,
      GamificationService.DAILY_POST_MAX_PER_DAY,
    );
    const clampedContactReply = Math.min(
      contactReplyCount,
      GamificationService.CONTACT_REPLY_MAX_PER_DAY,
    );

    const todayEarnedPoints =
      clampedDailyPost * GamificationService.DAILY_POST_REWARD +
      clampedContactReply * GamificationService.CONTACT_REPLY_REWARD;
    const maxDailyPoints =
      GamificationService.DAILY_POST_MAX_PER_DAY *
        GamificationService.DAILY_POST_REWARD +
      GamificationService.CONTACT_REPLY_MAX_PER_DAY *
        GamificationService.CONTACT_REPLY_REWARD;

    const tier = this.getProfessionalTier(user.professionalScore);

    return {
      professionalScore: user.professionalScore,
      tier,
      dayKey,
      todayEarnedPoints,
      maxDailyPoints,
      tasks: [
        {
          id: 'DAILY_POST',
          title: 'Đăng tin bất động sản hàng ngày',
          description:
            'Đăng thành công 1 tin bất động sản vượt qua kiểm duyệt trong ngày (chỉ cộng cho lần đầu tiên trong ngày, không áp dụng cho bài cộng đồng).',
          rewardPerStep: GamificationService.DAILY_POST_REWARD,
          currentCount: clampedDailyPost,
          targetCount: GamificationService.DAILY_POST_MAX_PER_DAY,
          earnedToday: clampedDailyPost * GamificationService.DAILY_POST_REWARD,
          maxPointsToday:
            GamificationService.DAILY_POST_MAX_PER_DAY *
            GamificationService.DAILY_POST_REWARD,
          completed:
            clampedDailyPost >= GamificationService.DAILY_POST_MAX_PER_DAY,
          actionHref: '/create-listing',
          actionLabel: 'Đăng tin ngay',
        },
        {
          id: 'CONTACT_REQUEST_REPLY',
          title: 'Phản hồi yêu cầu liên hệ',
          description:
            'Nhắn tin phản hồi người dùng đã gửi Yêu cầu liên hệ trên tin đăng của bạn kèm đính kèm tin đăng đó (mỗi người dùng/tin tính 1 lần, tối đa 3 điểm/ngày).',
          rewardPerStep: GamificationService.CONTACT_REPLY_REWARD,
          currentCount: clampedContactReply,
          targetCount: GamificationService.CONTACT_REPLY_MAX_PER_DAY,
          earnedToday:
            clampedContactReply * GamificationService.CONTACT_REPLY_REWARD,
          maxPointsToday:
            GamificationService.CONTACT_REPLY_MAX_PER_DAY *
            GamificationService.CONTACT_REPLY_REWARD,
          completed:
            clampedContactReply >=
            GamificationService.CONTACT_REPLY_MAX_PER_DAY,
          actionHref: '/my-listings',
          actionLabel: 'Xem tin của tôi',
        },
      ],
      penalties: [
        {
          id: 'MODERATION_VIOLATION',
          title: 'Đăng tin hoặc bài cộng đồng không vượt qua kiểm duyệt',
          pointsDelta: GamificationService.VIOLATION_PENALTY,
        },
        {
          id: 'POSTING_BAN_72H',
          title: 'Bị khóa tính năng đăng tin / cộng đồng 72 giờ (vi phạm 3 lần/72h)',
          pointsDelta: GamificationService.BAN_72H_PENALTY,
        },
      ],
      recentLogs: recentLogs.map((l) => ({
        ...l,
        createdAt: l.createdAt.toISOString(),
      })),
    };
  }
}
