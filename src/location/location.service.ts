import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class LocationService implements OnModuleInit {
  private readonly logger = new Logger(LocationService.name);
  private seedingPromise: Promise<void> | null = null;
  private static readonly VI_COLLATOR = new Intl.Collator('vi', {
    numeric: true,
    sensitivity: 'base',
  });
  private static readonly PINNED_CITY_ORDER = new Map<string, number>([
    ['HCM', 0],
    ['HN', 1],
    ['DN', 2],
  ]);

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

        const cities: Array<{ id: string; name: string }> = JSON.parse(
          fs.readFileSync(citiesPath, 'utf8'),
        );
        const districts: Array<{ id: string; name: string; cityId: string }> =
          JSON.parse(fs.readFileSync(districtsPath, 'utf8'));
        const wards: Array<{ id: string; name: string; districtId: string }> =
          JSON.parse(fs.readFileSync(wardsPath, 'utf8'));

        const [cityCount, districtCount, wardCount] = await Promise.all([
          this.prisma.city.count(),
          this.prisma.district.count(),
          this.prisma.ward.count(),
        ]);

        if (
          cityCount >= cities.length &&
          districtCount >= districts.length &&
          wardCount >= wards.length
        ) {
          return;
        }

        await this.prisma.city.createMany({
          data: cities,
          skipDuplicates: true,
        });

        await this.prisma.district.createMany({
          data: districts,
          skipDuplicates: true,
        });

        const WARD_CHUNK_SIZE = 2000;
        for (let i = 0; i < wards.length; i += WARD_CHUNK_SIZE) {
          await this.prisma.ward.createMany({
            data: wards.slice(i, i + WARD_CHUNK_SIZE),
            skipDuplicates: true,
          });
        }

        this.logger.log(
          `Auto-seeded nationwide locations: ${cities.length} cities, ${districts.length} districts, ${wards.length} wards.`,
        );
      } catch (error) {
        this.logger.error('Failed to auto-seed location data:', error);
      } finally {
        this.seedingPromise = null;
      }
    })();

    return this.seedingPromise;
  }

  private sortCitiesVietnamese<T extends { id: string; name: string }>(
    list: T[],
  ): T[] {
    return [...list].sort((a, b) => {
      const pa = LocationService.PINNED_CITY_ORDER.get(a.id) ?? 999;
      const pb = LocationService.PINNED_CITY_ORDER.get(b.id) ?? 999;
      if (pa !== pb) return pa - pb;
      return LocationService.VI_COLLATOR.compare(a.name, b.name);
    });
  }

  private sortByNameVietnamese<T extends { name: string }>(list: T[]): T[] {
    return [...list].sort((a, b) =>
      LocationService.VI_COLLATOR.compare(a.name, b.name),
    );
  }

  async getCities() {
    let cities = await this.prisma.city.findMany();

    if (cities.length < 63) {
      await this.ensureLocationsSeeded();
      cities = await this.prisma.city.findMany();
    }

    return this.sortCitiesVietnamese(cities);
  }

  async getDistricts(cityId: string) {
    const districts = await this.prisma.district.findMany({
      where: {
        cityId,
      },
    });
    return this.sortByNameVietnamese(districts);
  }

  async getWards(districtId: string) {
    const wards = await this.prisma.ward.findMany({
      where: {
        districtId,
      },
    });
    return this.sortByNameVietnamese(wards);
  }
}
