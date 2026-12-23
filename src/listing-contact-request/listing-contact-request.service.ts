import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { GamificationService } from '../gamification/gamification.service';
import {
  ContactRequestUserResponseDto,
  ListingContactRequestOnMyListingResponseDto,
} from './dto/response.dto';

const contactRequestUserInclude =
  Prisma.validator<Prisma.ListingContactRequestInclude>()({
    user: {
      select: {
        id: true,
        fullName: true,
        phone: true,
        email: true,
        avatarUrl: true,
      },
    },
  });

@Injectable()
export class ListingContactRequestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly gamificationService: GamificationService,
  ) {}

  async addContactRequest(
    listingId: string,
    userId: string,
    note?: string,
  ) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: {
        id: true,
        createdById: true,
        title: true,
        images: {
          select: { imageUrl: true },
          orderBy: { createdAt: 'asc' },
          take: 1,
        },
      },
    });

    if (!listing) {
      throw new NotFoundException('Listing not found');
    }

    if (listing.createdById === userId) {
      throw new BadRequestException(
        'Bạn không thể gửi yêu cầu liên hệ cho tin đăng của chính mình',
      );
    }

    try {
      const cleanedNote = note?.trim() ? note.trim() : null;

      const contactRequest = await this.prisma.listingContactRequest.create({
        data: {
          listingId,
          userId,
          note: cleanedNote,
        },
      });
      await this.gamificationService.syncSingleListingInteractionScore(
        listingId,
      );

      const [contactRequestCount, requester] = await Promise.all([
        this.prisma.listingContactRequest.count({
          where: { listingId },
        }),
        this.prisma.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            fullName: true,
            phone: true,
            email: true,
            avatarUrl: true,
          },
        }),
      ]);

      const firstImage = listing.images?.[0]?.imageUrl || null;
      const requesterName = requester?.fullName || 'Người dùng Homers';

      const notification = await this.prisma.notification.create({
        data: {
          userId: listing.createdById,
          type: 'LISTING_CONTACT_REQUEST',
          title: 'Yêu cầu liên hệ mới',
          content: `${requesterName} đã gửi yêu cầu liên hệ từ tin đăng của bạn.`,
          data: {
            listingId: listing.id,
            listingTitle: listing.title,
            listingImage: firstImage,
            contactRequestId: contactRequest.id,
            requesterId: userId,
            requesterName,
            requesterAvatar: requester?.avatarUrl || null,
            requesterPhone: requester?.phone || null,
            interestedUserId: userId,
            interestedUserName: requesterName,
            interestedUserAvatar: requester?.avatarUrl || null,
            interestedUserPhone: requester?.phone || null,
            note: cleanedNote,
          },
        },
      });

      const unreadCount = await this.prisma.notification.count({
        where: { userId: listing.createdById, isRead: false },
      });

      this.realtimeService.emitNewNotification(
        listing.createdById,
        notification,
        unreadCount,
      );

      this.realtimeService.emitContactRequestUpdated(listing.createdById, {
        listingId,
        contactRequestCount,
        action: 'ADD',
        user: {
          id: requester?.id || userId,
          requestId: contactRequest.id,
          userId: requester?.id || userId,
          fullName: requesterName,
          phone: requester?.phone || null,
          email: requester?.email || null,
          avatarUrl: requester?.avatarUrl || null,
          note: cleanedNote,
          createdAt: contactRequest.createdAt.toISOString(),
        },
      });

      return {
        ...contactRequest,
        contactRequestCount,
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new BadRequestException(
            'Bạn đã gửi yêu cầu liên hệ cho tin đăng này rồi',
          );
        }
      }
      throw error;
    }
  }

  async removeContactRequest(listingId: string, userId: string) {
    const existing = await this.prisma.listingContactRequest.findUnique({
      where: {
        listingId_userId: {
          listingId,
          userId,
        },
      },
    });

    if (!existing) {
      throw new NotFoundException('Contact request not found');
    }

    await this.prisma.listingContactRequest.delete({
      where: {
        listingId_userId: {
          listingId,
          userId,
        },
      },
    });
    await this.gamificationService.syncSingleListingInteractionScore(listingId);

    const [contactRequestCount, listing] = await Promise.all([
      this.prisma.listingContactRequest.count({
        where: { listingId },
      }),
      this.prisma.listing.findUnique({
        where: { id: listingId },
        select: { createdById: true },
      }),
    ]);

    if (listing) {
      this.realtimeService.emitContactRequestUpdated(listing.createdById, {
        listingId,
        contactRequestCount,
        action: 'REMOVE',
        user: { id: userId, userId },
      });
    }

    return {
      success: true,
      contactRequestCount,
    };
  }

  async getMyContactRequestStatus(listingId: string, userId: string) {
    const contactRequest = await this.prisma.listingContactRequest.findUnique({
      where: {
        listingId_userId: {
          listingId,
          userId,
        },
      },
    });

    return {
      requested: Boolean(contactRequest),
      contactRequest,
    };
  }

  async findMyContactRequestedListings(userId: string) {
    const requests = await this.prisma.listingContactRequest.findMany({
      where: { userId },
      include: {
        listing: {
          include: {
            city: true,
            district: true,
            ward: true,
            images: { orderBy: { createdAt: 'asc' } },
            createdBy: {
              select: {
                id: true,
                email: true,
                fullName: true,
                avatarUrl: true,
                bio: true,
                phone: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return requests.map((req) => req.listing);
  }

  async findListingContactRequests(
    listingId: string,
    requesterId: string,
  ): Promise<ContactRequestUserResponseDto[]> {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: { id: true, createdById: true },
    });

    if (!listing) {
      throw new NotFoundException('Listing not found');
    }

    if (listing.createdById !== requesterId) {
      throw new ForbiddenException('You are not the owner of this listing');
    }

    const requests = await this.prisma.listingContactRequest.findMany({
      where: { listingId },
      include: contactRequestUserInclude,
      orderBy: { createdAt: 'desc' },
    });

    return requests.map((req) => ({
      id: req.user.id,
      requestId: req.id,
      userId: req.user.id,
      fullName: req.user.fullName,
      phone: req.user.phone,
      email: req.user.email,
      avatarUrl: req.user.avatarUrl,
      note: req.note,
      createdAt: req.createdAt.toISOString(),
    }));
  }

  async findAllContactRequestsOnMyListings(
    userId: string,
  ): Promise<ListingContactRequestOnMyListingResponseDto[]> {
    const listings = await this.prisma.listing.findMany({
      where: { createdById: userId },
      select: { id: true },
    });

    const listingIds = listings.map((listing) => listing.id);

    if (listingIds.length === 0) {
      return [];
    }

    const requests = await this.prisma.listingContactRequest.findMany({
      where: { listingId: { in: listingIds } },
      include: {
        listing: {
          select: {
            id: true,
            title: true,
          },
        },
        user: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            email: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return requests.map((req) => ({
      id: req.id,
      listingId: req.listing.id,
      listingTitle: req.listing.title,
      userId: req.user.id,
      fullName: req.user.fullName,
      phone: req.user.phone,
      email: req.user.email,
      avatarUrl: req.user.avatarUrl,
      note: req.note,
      createdAt: req.createdAt.toISOString(),
    }));
  }
}
