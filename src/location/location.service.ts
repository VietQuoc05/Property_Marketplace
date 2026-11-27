import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class LocationService implements OnModuleInit {
  private readonly logger = new Logger(LocationService.name);
  private seedingPromise: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.ensureLocationsSeeded();
  }

  private async ensureLocationsSeeded(): Promise<void> {
    if (this.seedingPromise) {
      return this.seedingPromise;
    }

    this.seedingPromise = (async () => {
      try {
        const cityCount = await this.prisma.city.count();
        const districtCount = await this.prisma.district.count();
        const wardCount = await this.prisma.ward.count();

        if (cityCount > 0 && districtCount > 0 && wardCount > 0) {
          return;
        }

        const dataDir = path.join(process.cwd(), 'prisma', 'data');
        const citiesPath = path.join(dataDir, 'cities.json');
        const districtsPath = path.join(dataDir, 'districts.json');
        const wardsPath = path.join(dataDir, 'wards.json');

        if (
          !fs.existsSync(citiesPath) ||
          !fs.existsSync(districtsPath) ||
          !fs.existsSync(wardsPath)
        ) {
          this.logger.warn(
            `Location seed files not found in ${dataDir}, skipping auto-seed.`,
          );
          return;
        }

        const cities = JSON.parse(fs.readFileSync(citiesPath, 'utf8'));
        const districts = JSON.parse(fs.readFileSync(districtsPath, 'utf8'));
        const wards = JSON.parse(fs.readFileSync(wardsPath, 'utf8'));

        await this.prisma.city.createMany({
          data: cities,
          skipDuplicates: true,
        });

        await this.prisma.district.createMany({
          data: districts,
          skipDuplicates: true,
        });

        await this.prisma.ward.createMany({
          data: wards,
          skipDuplicates: true,
        });

        this.logger.log(
          `Auto-seeded locations: ${cities.length} cities, ${districts.length} districts, ${wards.length} wards.`,
        );
      } catch (error) {
        this.logger.error('Failed to auto-seed location data:', error);
      } finally {
        this.seedingPromise = null;
      }
    })();

    return this.seedingPromise;
  }

  async getCities() {
    let cities = await this.prisma.city.findMany({
      orderBy: {
        name: 'asc',
      },
    });

    if (cities.length === 0) {
      await this.ensureLocationsSeeded();
      cities = await this.prisma.city.findMany({
        orderBy: {
          name: 'asc',
        },
      });
    }

    return cities;
  }

  async getDistricts(cityId: string) {
    return this.prisma.district.findMany({
      where: {
        cityId,
      },
      orderBy: {
        name: 'asc',
      },
    });
  }

  async getWards(districtId: string) {
    return this.prisma.ward.findMany({
      where: {
        districtId,
      },
      orderBy: {
        name: 'asc',
      },
    });
  }
}
