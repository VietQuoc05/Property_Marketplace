import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { NotificationType } from '@prisma/client';

export interface CreateNotificationDto {
  userId: string;
  type: NotificationType;
  title: string;
  content: string;
  data?: any;
  isDeletable?: boolean;
}

@Injectable()
export class NotificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
  ) {}

  async createNotification(dto: CreateNotificationDto) {
    const notification = await this.prisma.notification.create({
      data: {
        userId: dto.userId,
        type: dto.type,
        title: dto.title,
        content: dto.content,
        data: dto.data ?? undefined,
        isDeletable: dto.isDeletable ?? true,
      },
    });

    const unreadCount = await this.prisma.notification.count({
      where: { userId: dto.userId, isRead: false },
    });

    this.realtimeService.emitNewNotification(dto.userId, notification, unreadCount);

    return notification;
  }

  /**
   * Sends a permanent, one-time-only notification reminding a social-linked user
   * to fill in their living location (cityId). Cannot be deleted.
   */
  async ensureLocationReminderOnce(userId: string) {
    const existing = await this.prisma.notification.findFirst({
      where: {
        userId,
        type: NotificationType.UPDATE_LOCATION_REMINDER,
      },
      select: { id: true },
    });

    if (existing) {
      return existing;
    }

    return this.createNotification({
      userId,
      type: NotificationType.UPDATE_LOCATION_REMINDER,
      title: 'Bổ sung khu vực sinh sống 📍',
      content:
        'Hãy cập nhật Tỉnh/Thành phố sinh sống trong Hồ sơ cá nhân để Homers gợi ý bất động sản phù hợp nhất với bạn.',
      data: {
        actionUrl: '/profile?editLocation=1',
        editLocation: true,
      },
      isDeletable: false,
    });
  }

  async getMyNotifications(userId: string, filter?: string) {
    const normalizedFilter = filter?.toUpperCase();
    const whereClause: any = { userId };

    if (normalizedFilter === 'LISTING') {
      whereClause.type = {
        in: [
          'LISTING_INTEREST',
          'LISTING_CONTACT_REQUEST',
          'LISTING_APPROVED',
          'LISTING_REJECTED',
        ],
      };
    } else if (normalizedFilter === 'UNREAD') {
      whereClause.isRead = false;
    }

    const [notifications, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.notification.count({
        where: { userId, isRead: false },
      }),
    ]);

    // Enrich CONTRACT_INVITATION notifications with real-time invitation status
    // and LISTING_INTEREST / LISTING_CONTACT_REQUEST notifications with latest user & listing info
    const invitationIds: string[] = [];
    const contractIdsWithoutInvId: string[] = [];
    const interestedUserIds: string[] = [];
    const listingIds: string[] = [];

    for (const n of notifications) {
      if (n.type === 'CONTRACT_INVITATION') {
        const d = (n.data as any) || {};
        if (d.invitationId) {
          invitationIds.push(d.invitationId);
        } else if (d.contractId) {
          contractIdsWithoutInvId.push(d.contractId);
        }
      } else if (
        n.type === 'LISTING_INTEREST' ||
        n.type === 'LISTING_CONTACT_REQUEST'
      ) {
        const d = (n.data as any) || {};
        const targetUserId = d.requesterId || d.interestedUserId;
        if (targetUserId) {
          interestedUserIds.push(targetUserId);
        }
        if (d.listingId) {
          listingIds.push(d.listingId);
        }
      } else if (n.type === 'LISTING_APPROVED' || n.type === 'LISTING_REJECTED') {
        const d = (n.data as any) || {};
        if (d.listingId) {
          listingIds.push(d.listingId);
        }
      }
    }

    let invitationsMap = new Map<string, string>();
    let contractToInvMap = new Map<string, { id: string; status: string }>();
    let usersMap = new Map<
      string,
      { fullName: string; avatarUrl: string | null; phone: string | null }
    >();
    let listingsMap = new Map<string, { title: string; imageUrl: string | null }>();

    if (invitationIds.length > 0) {
      const invitations = await this.prisma.contractInvitation.findMany({
        where: { id: { in: invitationIds } },
        select: { id: true, status: true },
      });
      invitationsMap = new Map(invitations.map((i) => [i.id, i.status]));
    }

    if (contractIdsWithoutInvId.length > 0) {
      const fallbackInvs = await this.prisma.contractInvitation.findMany({
        where: {
          contractId: { in: contractIdsWithoutInvId },
          inviteeId: userId,
        },
        select: { id: true, status: true, contractId: true },
      });
      for (const fi of fallbackInvs) {
        contractToInvMap.set(fi.contractId, { id: fi.id, status: fi.status });
      }
    }

    if (interestedUserIds.length > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: interestedUserIds } },
        select: { id: true, fullName: true, avatarUrl: true, phone: true },
      });
      for (const u of users) {
        usersMap.set(u.id, {
          fullName: u.fullName,
          avatarUrl: u.avatarUrl,
          phone: u.phone,
        });
      }
    }

    if (listingIds.length > 0) {
      const listings = await this.prisma.listing.findMany({
        where: { id: { in: listingIds } },
        select: {
          id: true,
          title: true,
          images: {
            select: { imageUrl: true },
            orderBy: { createdAt: 'asc' },
            take: 1,
          },
        },
      });
      for (const l of listings) {
        listingsMap.set(l.id, {
          title: l.title,
          imageUrl: l.images?.[0]?.imageUrl || null,
        });
      }
    }

    const enrichedNotifications = notifications.map((n) => {
      if (n.type === 'CONTRACT_INVITATION') {
        const data = (n.data as any) || {};
        let invId = data.invitationId;
        let invitationStatus = invId ? invitationsMap.get(invId) : undefined;

        if (!invitationStatus && data.contractId && contractToInvMap.has(data.contractId)) {
          const fi = contractToInvMap.get(data.contractId)!;
          invId = fi.id;
          invitationStatus = fi.status;
        }

        return {
          ...n,
          data: {
            ...data,
            invitationId: invId || data.invitationId,
            invitationStatus:
              invitationStatus || data.invitationStatus || 'PENDING',
          },
        };
      } else if (
        n.type === 'LISTING_INTEREST' ||
        n.type === 'LISTING_CONTACT_REQUEST'
      ) {
        const data = (n.data as any) || {};
        const targetUserId = data.requesterId || data.interestedUserId;
        const u = targetUserId ? usersMap.get(targetUserId) : null;
        const l = data.listingId ? listingsMap.get(data.listingId) : null;
        const resolvedName =
          u?.fullName ||
          data.requesterName ||
          data.interestedUserName ||
          'Người dùng Homers';
        const resolvedAvatar =
          u?.avatarUrl ?? data.requesterAvatar ?? data.interestedUserAvatar ?? null;
        const resolvedPhone =
          u?.phone ?? data.requesterPhone ?? data.interestedUserPhone ?? null;

        return {
          ...n,
          data: {
            ...data,
            listingTitle: l?.title || data.listingTitle || 'Tin đăng',
            listingImage: l?.imageUrl || data.listingImage || null,
            requesterId: targetUserId,
            requesterName: resolvedName,
            requesterAvatar: resolvedAvatar,
            requesterPhone: resolvedPhone,
            interestedUserId: targetUserId,
            interestedUserName: resolvedName,
            interestedUserAvatar: resolvedAvatar,
            interestedUserPhone: resolvedPhone,
          },
        };
      }
      return n;
    });

    return {
      notifications: enrichedNotifications,
      unreadCount,
    };
  }

  async markAsRead(id: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException('Cannot update notification of another user');
    }

    const updated = await this.prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });

    const unreadCount = await this.prisma.notification.count({
      where: { userId, isRead: false },
    });
    this.realtimeService.emitNotificationUnreadCount(userId, unreadCount);

    return updated;
  }

  async markAllAsRead(userId: string) {
    await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    this.realtimeService.emitNotificationUnreadCount(userId, 0);

    return { success: true };
  }

  async deleteNotification(id: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException('Cannot delete notification of another user');
    }

    if (
      notification.isDeletable === false ||
      notification.type === NotificationType.UPDATE_LOCATION_REMINDER
    ) {
      throw new ForbiddenException('Thông báo hệ thống này không thể xóa.');
    }

    await this.prisma.notification.delete({
      where: { id },
    });

    const unreadCount = await this.prisma.notification.count({
      where: { userId, isRead: false },
    });
    this.realtimeService.emitNotificationUnreadCount(userId, unreadCount);

    return { success: true };
  }
}
