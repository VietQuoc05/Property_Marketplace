import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, ProfessionalScoreEventType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';

@Injectable()
export class GamificationService {
  private readonly logger = new Logger(GamificationService.name);

  public static readonly DAILY_POST_REWARD = 1;
  public static readonly DAILY_POST_MAX_PER_DAY = 1;
  public static readonly CONTACT_REPLY_REWARD = 1;
  public static readonly CONTACT_REPLY_MAX_PER_DAY = 3;
  public static readonly FORUM_REPLY_REWARD = 1;
  public static readonly FORUM_REPLY_MAX_PER_DAY = 1;
  public static readonly VIOLATION_PENALTY = -1;
  public static readonly BAN_72H_PENALTY = -5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
  ) { }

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
    if (score >= 300) {
      return { label: 'Huyền thoại', code: 'NEON_CYAN' };
    }
    if (score >= 100) {
      return { label: 'Chuyên gia', code: 'DEEP_BLUE' };
    }
    if (score >= 50) {
      return { label: 'Uy tín', code: 'PURPLE' };
    }
    if (score >= 20) {
      return { label: 'Chuyên nghiệp', code: 'ORANGE' };
    }
    if (score >= 5) {
      return { label: 'Tích cực', code: 'YELLOW' };
    }
    return { label: 'Khởi đầu', code: 'GRAY' };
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

  private getEventTitle(
    type: ProfessionalScoreEventType,
    refs?: { listingId?: string | null; forumPostId?: string | null },
  ): string {
    switch (type) {
      case ProfessionalScoreEventType.DAILY_POST_APPROVED:
        return 'Đăng tin bất động sản hàng ngày';
      case ProfessionalScoreEventType.CONTACT_REQUEST_REPLY:
        return 'Phản hồi yêu cầu liên hệ';
      case ProfessionalScoreEventType.FORUM_POST_REPLY:
        return 'Phản hồi tin đăng cộng đồng';
      case ProfessionalScoreEventType.MODERATION_VIOLATION:
        return refs?.listingId
          ? 'Tin đăng không vượt qua kiểm duyệt'
          : 'Bài cộng đồng không vượt qua kiểm duyệt';
      case ProfessionalScoreEventType.POSTING_BAN_72H:
        return 'Bị khóa tính năng đăng tin / cộng đồng 72 giờ';
      default:
        return 'Cập nhật điểm chuyên nghiệp';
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
    violationReasons?: string[];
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

        const createdLog = await tx.professionalScoreLog.create({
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

        const todayLogs = await tx.professionalScoreLog.findMany({
          where: {
            userId: params.userId,
            dayKey,
          },
          select: { type: true },
        });

        return {
          applied: true as const,
          pointsDelta: params.pointsDelta,
          professionalScore: updatedUser.professionalScore,
          log: createdLog,
          todayLogs,
        };
      });

      if (txResult.applied) {
        await this.syncUserListingsInteractionScore(params.userId);

        const dailyPostCount = Math.min(
          txResult.todayLogs.filter(
            (l) => l.type === ProfessionalScoreEventType.DAILY_POST_APPROVED,
          ).length,
          GamificationService.DAILY_POST_MAX_PER_DAY,
        );
        const contactReplyCount = Math.min(
          txResult.todayLogs.filter(
            (l) => l.type === ProfessionalScoreEventType.CONTACT_REQUEST_REPLY,
          ).length,
          GamificationService.CONTACT_REPLY_MAX_PER_DAY,
        );
        const forumReplyCount = Math.min(
          txResult.todayLogs.filter(
            (l) => l.type === ProfessionalScoreEventType.FORUM_POST_REPLY,
          ).length,
          GamificationService.FORUM_REPLY_MAX_PER_DAY,
        );

        const todayEarnedPoints =
          dailyPostCount * GamificationService.DAILY_POST_REWARD +
          contactReplyCount * GamificationService.CONTACT_REPLY_REWARD +
          forumReplyCount * GamificationService.FORUM_REPLY_REWARD;
        const maxDailyPoints =
          GamificationService.DAILY_POST_MAX_PER_DAY *
            GamificationService.DAILY_POST_REWARD +
          GamificationService.CONTACT_REPLY_MAX_PER_DAY *
            GamificationService.CONTACT_REPLY_REWARD +
          GamificationService.FORUM_REPLY_MAX_PER_DAY *
            GamificationService.FORUM_REPLY_REWARD;

        let questProgress: {
          currentCount: number;
          targetCount: number;
          completed: boolean;
        } | null = null;

        if (params.type === ProfessionalScoreEventType.DAILY_POST_APPROVED) {
          questProgress = {
            currentCount: dailyPostCount,
            targetCount: GamificationService.DAILY_POST_MAX_PER_DAY,
            completed:
              dailyPostCount >= GamificationService.DAILY_POST_MAX_PER_DAY,
          };
        } else if (
          params.type === ProfessionalScoreEventType.CONTACT_REQUEST_REPLY
        ) {
          questProgress = {
            currentCount: contactReplyCount,
            targetCount: GamificationService.CONTACT_REPLY_MAX_PER_DAY,
            completed:
              contactReplyCount >=
              GamificationService.CONTACT_REPLY_MAX_PER_DAY,
          };
        } else if (
          params.type === ProfessionalScoreEventType.FORUM_POST_REPLY
        ) {
          questProgress = {
            currentCount: forumReplyCount,
            targetCount: GamificationService.FORUM_REPLY_MAX_PER_DAY,
            completed:
              forumReplyCount >= GamificationService.FORUM_REPLY_MAX_PER_DAY,
          };
        }

        const scoreAfter = txResult.professionalScore;
        const scoreBefore = scoreAfter - txResult.pointsDelta;
        const tierBefore = this.getProfessionalTier(scoreBefore);
        const tierAfter = this.getProfessionalTier(scoreAfter);

        this.realtimeService.emitGamificationScoreEvent(params.userId, {
          logId: txResult.log.id,
          userId: params.userId,
          type: params.type,
          category:
            params.pointsDelta > 0 ? 'QUEST_COMPLETED' : 'VIOLATION_PENALTY',
          title: this.getEventTitle(params.type, {
            listingId: params.listingId,
            forumPostId: params.forumPostId,
          }),
          reason: params.reason,
          violationReasons:
            params.violationReasons && params.violationReasons.length > 0
              ? params.violationReasons
              : undefined,
          pointsDelta: txResult.pointsDelta,
          scoreBefore,
          scoreAfter,
          tierBefore,
          tierAfter,
          questProgress,
          todayEarnedPoints,
          maxDailyPoints,
          listingId: params.listingId || null,
          forumPostId: params.forumPostId || null,
          createdAt: txResult.log.createdAt.toISOString(),
        });

        return {
          applied: true,
          pointsDelta: txResult.pointsDelta,
          professionalScore: txResult.professionalScore,
        };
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
   * +1 point when User B sends their first message to User A through User A's ForumPost (no listing needed).
   * - Applies only to another user's PUBLISHED forum post.
   * - Only counts on the first message sent by User B through that forumPost.
   * - Max +1 point/day (applies to the first such message of the day).
   */
  async awardForumPostReply(params: {
    senderId: string;
    recipientUserIds: string[];
    forumPostId?: string | null;
    currentMessageId?: string;
  }) {
    const { senderId, recipientUserIds, forumPostId, currentMessageId } =
      params;
    if (!forumPostId || !recipientUserIds || recipientUserIds.length === 0) {
      return { applied: false, pointsDelta: 0, skipReason: 'NO_FORUM_POST' };
    }

    const forumPost = await this.prisma.forumPost.findUnique({
      where: { id: forumPostId },
      select: {
        id: true,
        title: true,
        userId: true,
        status: true,
      },
    });

    if (!forumPost || forumPost.userId === senderId) {
      return {
        applied: false,
        pointsDelta: 0,
        skipReason: 'OWN_OR_INVALID_FORUM_POST',
      };
    }

    if (!recipientUserIds.includes(forumPost.userId)) {
      return {
        applied: false,
        pointsDelta: 0,
        skipReason: 'RECIPIENT_NOT_FORUM_AUTHOR',
      };
    }

    // Must be the first message sent by senderId through this specific forum post
    const [priorMessagesOnPost, priorScoreOnPost] = await Promise.all([
      this.prisma.message.count({
        where: {
          senderId,
          forumPostId: forumPost.id,
          ...(currentMessageId ? { id: { not: currentMessageId } } : {}),
        },
      }),
      this.prisma.professionalScoreLog.findFirst({
        where: {
          userId: senderId,
          type: ProfessionalScoreEventType.FORUM_POST_REPLY,
          forumPostId: forumPost.id,
        },
        select: { id: true },
      }),
    ]);

    if (priorMessagesOnPost > 0 || priorScoreOnPost) {
      return {
        applied: false,
        pointsDelta: 0,
        skipReason: 'ALREADY_REPLIED_TO_THIS_FORUM_POST',
      };
    }

    const dayKey = this.getVietnamDayKey();
    const dedupeKey = `FORUM_REPLY:${senderId}:${dayKey}`;

    return this.applyScoreEvent({
      userId: senderId,
      type: ProfessionalScoreEventType.FORUM_POST_REPLY,
      pointsDelta: GamificationService.FORUM_REPLY_REWARD,
      reason: `Phản hồi tin đăng cộng đồng "${forumPost.title}"`,
      dedupeKey,
      forumPostId: forumPost.id,
      targetUserId: forumPost.userId,
      dailyCap: GamificationService.FORUM_REPLY_MAX_PER_DAY,
    });
  }

  /**
   * -1 point when a user's listing or forum post fails moderation (genuine violation).
   */
  async penalizeModerationViolation(params: {
    userId: string;
    listingId?: string;
    forumPostId?: string;
    reasons?: string[];
  }) {
    const dedupeKey = params.listingId
      ? `VIOLATION:LISTING:${params.listingId}`
      : params.forumPostId
        ? `VIOLATION:FORUM:${params.forumPostId}`
        : undefined;

    const baseReason = params.listingId
      ? 'Tin đăng bất động sản không vượt qua kiểm duyệt'
      : 'Bài đăng cộng đồng không vượt qua kiểm duyệt';

    const cleanReasons = (params.reasons || [])
      .map((r) => String(r || '').trim())
      .filter(Boolean);
    const reason =
      cleanReasons.length > 0
        ? `${baseReason}: ${cleanReasons.join('; ')}`.slice(0, 280)
        : baseReason;

    return this.applyScoreEvent({
      userId: params.userId,
      type: ProfessionalScoreEventType.MODERATION_VIOLATION,
      pointsDelta: GamificationService.VIOLATION_PENALTY,
      reason,
      dedupeKey,
      listingId: params.listingId,
      forumPostId: params.forumPostId,
      violationReasons: cleanReasons,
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
          listingId: true,
          forumPostId: true,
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
    const forumReplyCount = todayLogs.filter(
      (l) => l.type === ProfessionalScoreEventType.FORUM_POST_REPLY,
    ).length;

    const clampedDailyPost = Math.min(
      dailyPostCount,
      GamificationService.DAILY_POST_MAX_PER_DAY,
    );
    const clampedContactReply = Math.min(
      contactReplyCount,
      GamificationService.CONTACT_REPLY_MAX_PER_DAY,
    );
    const clampedForumReply = Math.min(
      forumReplyCount,
      GamificationService.FORUM_REPLY_MAX_PER_DAY,
    );

    const todayEarnedPoints =
      clampedDailyPost * GamificationService.DAILY_POST_REWARD +
      clampedContactReply * GamificationService.CONTACT_REPLY_REWARD +
      clampedForumReply * GamificationService.FORUM_REPLY_REWARD;
    const maxDailyPoints =
      GamificationService.DAILY_POST_MAX_PER_DAY *
        GamificationService.DAILY_POST_REWARD +
      GamificationService.CONTACT_REPLY_MAX_PER_DAY *
        GamificationService.CONTACT_REPLY_REWARD +
      GamificationService.FORUM_REPLY_MAX_PER_DAY *
        GamificationService.FORUM_REPLY_REWARD;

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
          description: 'Đăng 1 tin bất động sản hợp lệ đầu tiên trong ngày.',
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
          description: 'Nhắn tin kèm tin đăng cho khách đã gửi yêu cầu liên hệ.',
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
        {
          id: 'FORUM_POST_REPLY',
          title: 'Phản hồi tin đăng cộng đồng',
          description: 'Nhắn tin đầu tiên trong ngày qua tin cộng đồng của người khác.',
          rewardPerStep: GamificationService.FORUM_REPLY_REWARD,
          currentCount: clampedForumReply,
          targetCount: GamificationService.FORUM_REPLY_MAX_PER_DAY,
          earnedToday:
            clampedForumReply * GamificationService.FORUM_REPLY_REWARD,
          maxPointsToday:
            GamificationService.FORUM_REPLY_MAX_PER_DAY *
            GamificationService.FORUM_REPLY_REWARD,
          completed:
            clampedForumReply >= GamificationService.FORUM_REPLY_MAX_PER_DAY,
          actionHref: '/forum',
          actionLabel: 'Xem cộng đồng',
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
          title: 'Bị khóa tính năng đăng tin / cộng đồng 72 giờ',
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
