import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

jest.mock('../realtime/realtime.service', () => ({
  RealtimeService: class {
    emitNewNotification = jest.fn();
    emitContactRequestUpdated = jest.fn();
  },
}));

import { ListingContactRequestService } from './listing-contact-request.service';

describe('ListingContactRequestService', () => {
  let service: ListingContactRequestService;
  let prismaMock: any;
  let realtimeMock: any;

  beforeEach(() => {
    prismaMock = {
      listing: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      listingContactRequest: {
        create: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        delete: jest.fn(),
        findMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
      notification: {
        create: jest.fn(),
        count: jest.fn(),
      },
    };

    realtimeMock = {
      emitNewNotification: jest.fn(),
      emitContactRequestUpdated: jest.fn(),
    };

    service = new ListingContactRequestService(prismaMock, realtimeMock);
  });

  it('creates contact request, saves LISTING_CONTACT_REQUEST notification, and emits realtime events', async () => {
    const now = new Date('2026-12-02T06:00:00.000Z');

    prismaMock.listing.findUnique.mockResolvedValue({
      id: 'listing-1',
      createdById: 'owner-1',
      title: 'Căn hộ Studio Quận 1',
      images: [{ imageUrl: 'https://img.example.com/main.jpg' }],
    });
    prismaMock.listingContactRequest.create.mockResolvedValue({
      id: 'req-1',
      listingId: 'listing-1',
      userId: 'requester-1',
      note: 'Gọi giúp tôi buổi chiều',
      createdAt: now,
    });
    prismaMock.listingContactRequest.count.mockResolvedValue(3);
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'requester-1',
      fullName: 'Nguyễn Văn A',
      phone: '0901234567',
      email: 'a@example.com',
      avatarUrl: null,
    });
    prismaMock.notification.create.mockResolvedValue({
      id: 'notif-1',
      userId: 'owner-1',
      type: 'LISTING_CONTACT_REQUEST',
    });
    prismaMock.notification.count.mockResolvedValue(2);

    const res = await service.addContactRequest(
      'listing-1',
      'requester-1',
      '  Gọi giúp tôi buổi chiều  ',
    );

    expect(res.contactRequestCount).toBe(3);
    expect(prismaMock.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'owner-1',
          type: 'LISTING_CONTACT_REQUEST',
          title: 'Yêu cầu liên hệ mới',
        }),
      }),
    );
    expect(realtimeMock.emitNewNotification).toHaveBeenCalledWith(
      'owner-1',
      expect.objectContaining({ id: 'notif-1' }),
      2,
    );
    expect(realtimeMock.emitContactRequestUpdated).toHaveBeenCalledWith(
      'owner-1',
      expect.objectContaining({
        listingId: 'listing-1',
        contactRequestCount: 3,
        action: 'ADD',
      }),
    );
  });

  it('prevents owner from requesting contact on their own listing', async () => {
    prismaMock.listing.findUnique.mockResolvedValue({
      id: 'listing-1',
      createdById: 'owner-1',
      title: 'Tin của tôi',
      images: [],
    });

    await expect(
      service.addContactRequest('listing-1', 'owner-1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects duplicate contact request with BadRequestException', async () => {
    prismaMock.listing.findUnique.mockResolvedValue({
      id: 'listing-1',
      createdById: 'owner-1',
      title: 'Tin đăng',
      images: [],
    });
    prismaMock.listingContactRequest.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.15.0',
      }),
    );

    await expect(
      service.addContactRequest('listing-1', 'requester-1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('allows only the listing owner to view listing contact requests', async () => {
    prismaMock.listing.findUnique.mockResolvedValue({
      id: 'listing-1',
      createdById: 'owner-1',
    });

    await expect(
      service.findListingContactRequests('listing-1', 'stranger-1'),
    ).rejects.toThrow(ForbiddenException);

    prismaMock.listingContactRequest.findMany.mockResolvedValue([
      {
        id: 'req-1',
        note: null,
        createdAt: new Date('2026-12-02T06:00:00.000Z'),
        user: {
          id: 'requester-1',
          fullName: 'Nguyễn Văn A',
          phone: '0901234567',
          email: 'a@example.com',
          avatarUrl: null,
        },
      },
    ]);

    const list = await service.findListingContactRequests('listing-1', 'owner-1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'requester-1',
      requestId: 'req-1',
      fullName: 'Nguyễn Văn A',
      phone: '0901234567',
    });
  });

  it('throws NotFoundException when listing does not exist', async () => {
    prismaMock.listing.findUnique.mockResolvedValue(null);
    await expect(
      service.findListingContactRequests('missing', 'owner-1'),
    ).rejects.toThrow(NotFoundException);
  });
});
