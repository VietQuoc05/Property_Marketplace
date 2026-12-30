import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { JwtService } from '@nestjs/jwt';

import * as bcrypt from 'bcrypt';

import { AuthProvider, User } from '@prisma/client';

import { UserService } from '../user/user.service';
import { NotificationService } from '../notification/notification.service';

import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';

interface SocialProfile {
  provider: AuthProvider;
  providerAccountId: string;
  email?: string;
  fullName: string;
  avatarUrl?: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
    private readonly notificationService: NotificationService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.userService.findByPhone(dto.phone);

    if (existing) {
      throw new BadRequestException('Số điện thoại này đã được đăng ký.');
    }

    const password = await bcrypt.hash(dto.password, 10);
    const trimmedFullName = (dto.fullName || '').trim().replace(/\s+/g, ' ');
    const needsPhoneOnboarding = trimmedFullName.length === 0;

    const user = await this.userService.create({
      phone: dto.phone,
      password,
      fullName: trimmedFullName,
      needsPhoneOnboarding,
    });

    const accessToken = await this.jwtService.signAsync({
      sub: user.id,
    });

    return {
      accessToken,
      needsPhoneOnboarding: user.needsPhoneOnboarding,
      user: {
        id: user.id,
        phone: user.phone,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        cityId: user.cityId,
        needsPhoneOnboarding: user.needsPhoneOnboarding,
      },
    };
  }

  async login(dto: LoginDto) {
    const user = await this.userService.findByPhone(dto.phone);

    if (!user || !user.password) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const matched = await bcrypt.compare(dto.password, user.password);

    if (!matched) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const accessToken = await this.jwtService.signAsync({
      sub: user.id,
    });

    return {
      accessToken,
      needsPhoneOnboarding: user.needsPhoneOnboarding,
      user: {
        id: user.id,
        phone: user.phone,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        cityId: user.cityId,
        needsPhoneOnboarding: user.needsPhoneOnboarding,
      },
    };
  }

  async socialLogin(profile: SocialProfile) {
    const socialAccount = await this.userService.findBySocialAccount(
      profile.provider,
      profile.providerAccountId,
    );

    let user: Omit<User, 'password'> | User | null = null;
    let isFirstSocialLink = false;

    if (socialAccount) {
      user = socialAccount.user;
      if (!user.avatarUrl && profile.avatarUrl) {
        user = await this.userService.update(user.id, {
          avatarUrl: profile.avatarUrl,
        });
      }
    } else {
      isFirstSocialLink = true;
      if (profile.email) {
        user = await this.userService.findByEmail(profile.email);
      }

      if (!user) {
        user = await this.userService.create({
          email: profile.email,
          fullName: profile.fullName,
          avatarUrl: profile.avatarUrl,
          hideEmail: true,
        });
      } else if (!user.avatarUrl && profile.avatarUrl) {
        user = await this.userService.update(user.id, {
          avatarUrl: profile.avatarUrl,
        });
      }

      await this.userService.createSocialAccount(
        user.id,
        profile.provider,
        profile.providerAccountId,
      );
    }

    // Send a permanent one-time notification prompting the user to add their location
    // right after registering/linking via Google or Facebook (if location isn't set yet)
    if (isFirstSocialLink && !user.cityId) {
      await this.notificationService.ensureLocationReminderOnce(user.id);
    }

    const accessToken = await this.jwtService.signAsync({
      sub: user.id,
    });

    const needsOnboarding = !user.phone || !user.cityId;

    return {
      accessToken,
      needsOnboarding,
      user: {
        id: user.id,
        phone: user.phone,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        cityId: user.cityId,
        needsPhoneOnboarding: user.needsPhoneOnboarding,
      },
    };
  }

  async logout() {
    return {
      message: 'Logged out successfully',
    };
  }
}
