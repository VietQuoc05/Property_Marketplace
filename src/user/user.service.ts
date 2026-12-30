import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthProvider, ListingStatus, Prisma, User } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { CompleteOnboardingDto } from './dto/complete-onboarding.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdatePrivacySettingsDto } from './dto/update-privacy-settings.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import {
  sanitizeListingCreator,
  sanitizePublicUser,
} from './utils/user-privacy.util';

@Injectable()
export class UserService {
  private static readonly NAME_CHANGE_COOLDOWN_HOURS = 72;
  private static readonly NAME_CHANGE_COOLDOWN_MS =
    UserService.NAME_CHANGE_COOLDOWN_HOURS * 60 * 60 * 1000;

  constructor(private readonly prisma: PrismaService) {}

  async create(createUserDto: CreateUserDto): Promise<User> {
    return this.prisma.user.create({
      data: createUserDto,
    });
  }

  async findAll() {
    const users = await this.prisma.user.findMany({
      omit: {
        password: true,
      },

      orderBy: {
        createdAt: 'desc',
      },
    });

    return users.map((user) => sanitizePublicUser(user));
  }

  async findById(id: string) {
    return this.prisma.user.findUnique({
      where: {
        id,
      },

      omit: {
        password: true,
      },
    });
  }

  async findPublicById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: {
        id,
      },

      omit: {
        password: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    return sanitizePublicUser(user);
  }

  async getPrivacySettings(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        email: true,
        hidePhone: true,
        hideEmail: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    return {
      hidePhone: user.hidePhone,
      hideEmail: user.hideEmail,
      hasPhone: Boolean(user.phone),
      hasEmail: Boolean(user.email),
    };
  }

  async updatePrivacySettings(
    userId: string,
    dto: UpdatePrivacySettingsDto,
  ) {
    const data: Prisma.UserUpdateInput = {};

    if (dto.hidePhone !== undefined) {
      data.hidePhone = dto.hidePhone;
    }

    if (dto.hideEmail !== undefined) {
      data.hideEmail = dto.hideEmail;
    }

    return this.prisma.user.update({
      where: { id: userId },
      data,
      omit: {
        password: true,
      },
    });
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: {
        email,
      },
    });
  }

  async findByPhone(phone: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: {
        phone,
      },
    });
  }

  async findBySocialAccount(provider: AuthProvider, providerAccountId: string) {
    return this.prisma.socialAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider,
          providerAccountId,
        },
      },
      include: {
        user: true,
      },
    });
  }

  async createSocialAccount(
    userId: string,
    provider: AuthProvider,
    providerAccountId: string,
  ) {
    return this.prisma.socialAccount.create({
      data: {
        userId,
        provider,
        providerAccountId,
      },
    });
  }

  async update(id: string, updateUserDto: UpdateUserDto) {
    const data: Record<string, unknown> = {};

    if (updateUserDto.bio !== undefined) {
      data.bio = updateUserDto.bio;
    }

    if (updateUserDto.avatarUrl !== undefined) {
      data.avatarUrl = updateUserDto.avatarUrl;
    }

    if (updateUserDto.cityId !== undefined) {
      data.cityId = updateUserDto.cityId;
    }

    return this.prisma.user.update({
      where: {
        id,
      },

      data,

      omit: {
        password: true,
      },
    });
  }

  private computeNameChangeStatus(nameChangedAt: Date | null) {
    if (!nameChangedAt) {
      return {
        canChange: true,
        cooldownHours: UserService.NAME_CHANGE_COOLDOWN_HOURS,
        lastChangedAt: null,
        nextAllowedAt: null,
        remainingMs: 0,
        remainingHours: 0,
        message: 'Bạn đủ điều kiện để đổi tên hiển thị.',
      };
    }

    const nextAllowedMs =
      nameChangedAt.getTime() + UserService.NAME_CHANGE_COOLDOWN_MS;
    const remainingMs = Math.max(0, nextAllowedMs - Date.now());

    if (remainingMs === 0) {
      return {
        canChange: true,
        cooldownHours: UserService.NAME_CHANGE_COOLDOWN_HOURS,
        lastChangedAt: nameChangedAt.toISOString(),
        nextAllowedAt: null,
        remainingMs: 0,
        remainingHours: 0,
        message: 'Bạn đủ điều kiện để đổi tên hiển thị.',
      };
    }

    const totalMinutes = Math.ceil(remainingMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const remainingText =
      hours > 0
        ? minutes > 0
          ? `${hours} giờ ${minutes} phút`
          : `${hours} giờ`
        : `${minutes} phút`;

    return {
      canChange: false,
      cooldownHours: UserService.NAME_CHANGE_COOLDOWN_HOURS,
      lastChangedAt: nameChangedAt.toISOString(),
      nextAllowedAt: new Date(nextAllowedMs).toISOString(),
      remainingMs,
      remainingHours: Math.ceil(remainingMs / 3_600_000),
      message: `Bạn vừa đổi tên gần đây. Vui lòng chờ thêm ${remainingText} (đủ 72 giờ) mới có thể đổi tên tiếp.`,
    };
  }

  async checkNameChangeEligibility(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        nameChangedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    return {
      fullName: user.fullName,
      ...this.computeNameChangeStatus(user.nameChangedAt),
    };
  }

  async updateFullName(userId: string, fullName: string) {
    const normalized = fullName.trim().replace(/\s+/g, ' ');
    if (normalized.length < 2 || normalized.length > 60) {
      throw new BadRequestException(
        'Tên hiển thị phải từ 2 đến 60 ký tự.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        nameChangedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    const status = this.computeNameChangeStatus(user.nameChangedAt);
    if (!status.canChange) {
      throw new BadRequestException(status.message);
    }

    if (normalized === user.fullName) {
      throw new BadRequestException(
        'Tên mới trùng với tên hiện tại của bạn.',
      );
    }

    const now = new Date();
    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        fullName: normalized,
        nameChangedAt: now,
      },
      omit: {
        password: true,
      },
    });

    return {
      user: updatedUser,
      eligibility: this.computeNameChangeStatus(now),
    };
  }

  async completePhoneOnboarding(userId: string, dto: CompleteOnboardingDto) {
    const normalizedName = dto.fullName.trim().replace(/\s+/g, ' ');
    if (normalizedName.length < 2 || normalizedName.length > 60) {
      throw new BadRequestException('Họ và tên phải từ 2 đến 60 ký tự.');
    }

    const trimmedCityId = dto.cityId.trim();
    if (!trimmedCityId) {
      throw new BadRequestException('Vui lòng chọn khu vực sinh sống.');
    }

    const [user, city] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          fullName: true,
          cityId: true,
          needsPhoneOnboarding: true,
        },
      }),
      this.prisma.city.findUnique({
        where: { id: trimmedCityId },
        select: { id: true },
      }),
    ]);

    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng.');
    }

    if (!city) {
      throw new BadRequestException('Khu vực sinh sống không hợp lệ.');
    }

    if (
      !user.needsPhoneOnboarding &&
      Boolean(user.fullName?.trim()) &&
      Boolean(user.cityId)
    ) {
      throw new BadRequestException(
        'Hồ sơ của bạn đã được hoàn tất trước đó.',
      );
    }

    return this.prisma.user.update({
      where: { id: userId },
      data: {
        fullName: normalizedName,
        cityId: city.id,
        needsPhoneOnboarding: false,
      },
      omit: {
        password: true,
      },
    });
  }

  async setPhone(id: string, phone: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    if (user.phone) {
      throw new BadRequestException(
        'Phone number is already set and cannot be changed',
      );
    }

    const existing = await this.prisma.user.findUnique({
      where: { phone },
    });

    if (existing) {
      throw new BadRequestException(
        'This phone number is already in use',
      );
    }

    return this.prisma.user.update({
      where: { id },
      data: { phone },
      omit: {
        password: true,
      },
    });
  }

  async getUserListings(userId: string, status?: ListingStatus) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const where: Prisma.ListingWhereInput = {
      createdById: userId,
    };

    if (status) {
      where.status = status;
    } else {
      where.status = ListingStatus.PUBLISHED;
    }

    const listings = await this.prisma.listing.findMany({
      where,
      include: {
        city: true,
        district: true,
        ward: true,
        images: { orderBy: { createdAt: 'asc' } },
        moderation: true,
        createdBy: {
          select: {
            id: true,
            email: true,
            fullName: true,
            avatarUrl: true,
            bio: true,
            phone: true,
            hidePhone: true,
            hideEmail: true,
            professionalScore: true,
          },
        },
        _count: {
          select: {
            interests: true,
            contactRequests: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return listings.map((listing) => sanitizeListingCreator(listing));
  }
}
