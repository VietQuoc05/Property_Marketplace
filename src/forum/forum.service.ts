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
  constructor(
    private readonly prisma: PrismaService,
    private readonly moderationService: AiModerationService,
    private readonly realtimeService: RealtimeService,
  ) {}

  async create(userId: string, dto: CreateForumPostDto) {
    const created = await this.prisma.forumPost.create({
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

    // Enqueue forum post for text-only AI content moderation via Upstash Redis BullMQ
    await this.moderationService.enqueueForumPostModeration(created.id);

    return {
      ...created,
      user: sanitizePublicUser(created.user),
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

    const posts = await this.prisma.forumPost.findMany({
      where,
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
