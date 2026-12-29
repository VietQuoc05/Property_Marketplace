import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { ForumPostStatus, NeedType, NeedSaleType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AiModerationService } from '../ai-moderation/ai-moderation.service';
import { RealtimeService } from '../realtime/realtime.service';
import { CreateForumPostDto } from './dto/create-forum-post.dto';
import { sanitizePublicUser } from '../user/utils/user-privacy.util';

interface FindAllForumPostsQuery {
  cityId?: string;
  districtId?: string;
  wardId?: string;
  needType?: NeedType;
  needSaleType?: NeedSaleType;
  page?: string;
  limit?: string;
}

const forumPostInclude = Prisma.validator<Prisma.ForumPostInclude>()({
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
});

@Injectable()
export class ForumService {
  private static readonly FORUM_POST_COOLDOWN_MS = 24 * 60 * 60 * 1000;
  private static readonly FORUM_VIOLATION_WINDOW_MS = 72 * 60 * 60 * 1000;
  private static readonly MAX_FORUM_VIOLATIONS_BEFORE_BAN = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly moderationService: AiModerationService,
    private readonly realtimeService: RealtimeService,
  ) {}

  private formatRemainingDuration(remainingMs: number): string {
    const totalMinutes = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0 && minutes > 0) {
      return `${hours} giờ ${minutes} phút`;
    }
    if (hours > 0) {
      return `${hours} giờ`;
    }
    return `${minutes} phút`;
  }

  async getPostingStatus(userId: string) {
    const now = new Date();
    const violationWindowStart = new Date(
      now.getTime() - ForumService.FORUM_VIOLATION_WINDOW_MS,
    );

    const [user, pendingPost, latestPublishedPost, recentViolationCount] =
      await Promise.all([
        this.prisma.user.findUnique({
          where: { id: userId },
          select: {
            lastForumPostAt: true,
            forumBannedUntil: true,
          },
        }),
        this.prisma.forumPost.findFirst({
          where: {
            userId,
            status: ForumPostStatus.PENDING_REVIEW,
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, createdAt: true },
        }),
        this.prisma.forumPost.findFirst({
          where: {
            userId,
            status: ForumPostStatus.PUBLISHED,
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
        this.prisma.forumViolation.count({
          where: {
            userId,
            createdAt: { gte: violationWindowStart },
          },
        }),
      ]);

    // 1. Check 72h ban (3 violations within 72h)
    const bannedUntil =
      user?.forumBannedUntil && user.forumBannedUntil > now
        ? user.forumBannedUntil
        : null;

    if (bannedUntil) {
      const remainingMs = bannedUntil.getTime() - now.getTime();
      const unlockTimeText = bannedUntil.toLocaleString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });

      return {
        canPost: false,
        isBanned: true,
        bannedUntil: bannedUntil.toISOString(),
        lastPostAt: null,
        nextAllowedAt: bannedUntil.toISOString(),
        remainingMs,
        cooldownHours: 72,
        cooldownMinutes: 72 * 60,
        blockReason: 'BANNED' as const,
        recentViolationCount,
        maxViolations: ForumService.MAX_FORUM_VIOLATIONS_BEFORE_BAN,
        message: `Tính năng đăng tin diễn đàn của bạn đang tạm khóa 72 giờ do có từ 3 bài vi phạm kiểm duyệt trong 72 giờ. Bạn có thể đăng lại sau ${this.formatRemainingDuration(remainingMs)} (lúc ${unlockTimeText}).`,
      };
    }

    // 2. Prevent duplicate submit while a post is currently being AI-reviewed
    if (pendingPost) {
      return {
        canPost: false,
        isBanned: false,
        bannedUntil: null,
        lastPostAt: pendingPost.createdAt.toISOString(),
        nextAllowedAt: null,
        remainingMs: 0,
        cooldownHours: 0,
        cooldownMinutes: 0,
        blockReason: 'PENDING_REVIEW' as const,
        recentViolationCount,
        maxViolations: ForumService.MAX_FORUM_VIOLATIONS_BEFORE_BAN,
        message:
          'Bài đăng trước của bạn đang được AI kiểm duyệt. Vui lòng đợi trong giây lát...',
      };
    }

    // 3. Check 24h cooldown from last PUBLISHED forum post (rejected posts can repost immediately!)
    let effectiveLastPublishedAt: Date | null = null;
    if (user?.lastForumPostAt && latestPublishedPost?.createdAt) {
      effectiveLastPublishedAt =
        user.lastForumPostAt > latestPublishedPost.createdAt
          ? user.lastForumPostAt
          : latestPublishedPost.createdAt;
    } else {
      effectiveLastPublishedAt =
        user?.lastForumPostAt || latestPublishedPost?.createdAt || null;
    }

    if (effectiveLastPublishedAt) {
      const nextAllowedAt = new Date(
        effectiveLastPublishedAt.getTime() +
          ForumService.FORUM_POST_COOLDOWN_MS,
      );
      if (nextAllowedAt > now) {
        const remainingMs = nextAllowedAt.getTime() - now.getTime();
        const unlockTimeText = nextAllowedAt.toLocaleString('vi-VN', {
          timeZone: 'Asia/Ho_Chi_Minh',
          hour: '2-digit',
          minute: '2-digit',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        });

        return {
          canPost: false,
          isBanned: false,
          bannedUntil: null,
          lastPostAt: effectiveLastPublishedAt.toISOString(),
          nextAllowedAt: nextAllowedAt.toISOString(),
          remainingMs,
          cooldownHours: 24,
          cooldownMinutes: 1440,
          blockReason: 'COOLDOWN_24H' as const,
          recentViolationCount,
          maxViolations: ForumService.MAX_FORUM_VIOLATIONS_BEFORE_BAN,
          message: `Bạn chỉ được phép đăng tin mới trên diễn đàn sau ít nhất 24 giờ kể từ bài đăng đã duyệt trước đó. Bạn có thể đăng lại sau ${this.formatRemainingDuration(remainingMs)} (lúc ${unlockTimeText}).`,
        };
      }
    }

    // 4. Allowed to post immediately (including right after a REJECTED post with < 3 violations)
    return {
      canPost: true,
      isBanned: false,
      bannedUntil: null,
      lastPostAt: effectiveLastPublishedAt
        ? effectiveLastPublishedAt.toISOString()
        : null,
      nextAllowedAt: null,
      remainingMs: 0,
      cooldownHours: 24,
      cooldownMinutes: 1440,
      blockReason: null,
      recentViolationCount,
      maxViolations: ForumService.MAX_FORUM_VIOLATIONS_BEFORE_BAN,
      message: null,
    };
  }

  async create(userId: string, dto: CreateForumPostDto) {
    const postingStatus = await this.getPostingStatus(userId);
    if (!postingStatus.canPost) {
      throw new ForbiddenException(
        postingStatus.message ||
          'Bạn hiện chưa thể đăng bài mới trên diễn đàn.',
      );
    }

    // Find previously rejected forum posts by this owner so they are auto-removed when posting a new one
    const rejectedPosts = await this.prisma.forumPost.findMany({
      where: {
        userId,
        status: ForumPostStatus.REJECTED,
      },
      select: { id: true },
    });
    const rejectedPostIds = rejectedPosts.map((p) => p.id);

    const created = await this.prisma.$transaction(async (tx) => {
      if (rejectedPostIds.length > 0) {
        await tx.forumPost.deleteMany({
          where: {
            id: { in: rejectedPostIds },
            userId,
          },
        });
      }

      return tx.forumPost.create({
        data: {
          title: dto.title.trim(),
          detail: dto.detail.trim(),
          status: ForumPostStatus.PENDING_REVIEW,
          userId,
          needType: dto.needType || null,
          needSaleType: dto.needSaleType || null,
          cityId: dto.cityId || null,
          districtId: dto.districtId || null,
          wardId: dto.wardId || null,
        },
        include: forumPostInclude,
      });
    });

    for (const deletedId of rejectedPostIds) {
      this.realtimeService.emitForumPostDeleted(deletedId);
    }

    // Enqueue forum post for text-only AI content moderation via Upstash Redis BullMQ
    await this.moderationService.enqueueForumPostModeration(created.id);

    return {
      ...created,
      user: sanitizePublicUser(created.user),
      deletedRejectedPostIds: rejectedPostIds,
    };
  }

  async findAll(query?: FindAllForumPostsQuery) {
    const where: Prisma.ForumPostWhereInput = {
      status: ForumPostStatus.PUBLISHED,
    };
    if (query?.cityId) where.cityId = query.cityId;
    if (query?.districtId) where.districtId = query.districtId;
    if (query?.wardId) where.wardId = query.wardId;
    if (query?.needType) where.needType = query.needType;
    if (query?.needSaleType) where.needSaleType = query.needSaleType;

    const orderBy: Prisma.ForumPostOrderByWithRelationInput[] = [
      { createdAt: 'desc' },
      { id: 'desc' },
    ];

    const isPaginated = query?.page !== undefined || query?.limit !== undefined;
    if (isPaginated) {
      const page = Math.max(1, Number(query?.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(query?.limit) || 10));
      const skip = (page - 1) * limit;

      const [posts, total] = await Promise.all([
        this.prisma.forumPost.findMany({
          where,
          orderBy,
          skip,
          take: limit,
          include: forumPostInclude,
        }),
        this.prisma.forumPost.count({ where }),
      ]);

      return {
        data: posts.map((post) => ({
          ...post,
          user: sanitizePublicUser(post.user),
        })),
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };
    }

    const posts = await this.prisma.forumPost.findMany({
      where,
      orderBy,
      include: forumPostInclude,
    });

    return posts.map((post) => ({
      ...post,
      user: sanitizePublicUser(post.user),
    }));
  }

  async findMyPosts(userId: string) {
    const posts = await this.prisma.forumPost.findMany({
      where: {
        userId,
      },
      orderBy: {
        createdAt: 'desc',
      },
      include: forumPostInclude,
    });

    return posts.map((post) => ({
      ...post,
      user: sanitizePublicUser(post.user),
    }));
  }

  async findOne(id: string) {
    const post = await this.prisma.forumPost.findUnique({
      where: { id },
      include: forumPostInclude,
    });

    if (!post) {
      throw new NotFoundException('Không tìm thấy bài đăng');
    }

    return {
      ...post,
      user: sanitizePublicUser(post.user),
    };
  }

  async remove(id: string, userId: string) {
    const post = await this.prisma.forumPost.findUnique({
      where: { id },
    });

    if (!post) {
      throw new NotFoundException('Không tìm thấy bài đăng');
    }

    if (post.userId !== userId) {
      throw new ForbiddenException('Bạn không có quyền xóa bài đăng này');
    }

    await this.prisma.forumPost.delete({
      where: { id },
    });

    this.realtimeService.emitForumPostDeleted(id);

    return { success: true, message: 'Đã xóa bài đăng thành công' };
  }
}
