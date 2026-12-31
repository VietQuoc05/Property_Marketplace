import { Injectable } from '@nestjs/common';

export interface CandidateSnapshot<T = any> {
  version: string;
  groupKey: string;
  items: T[];
  /**
   * For two-phase snapshots (preferredCity first, then otherCities):
   * phaseOfItem[i] records whether items[i] came from phase 1 or phase 2
   * so deep scroll beyond the cached window can hand off seamlessly to PostgreSQL keyset cursor.
   */
  itemPhases: Array<1 | 2>;
  hasMoreBeyondSnapshot: boolean;
  nextPhaseAfterSnapshot: 1 | 2;
  createdAtMs: number;
  expiresAtMs: number;
  retainUntilMs: number;
}

@Injectable()
export class FeedCacheService {
  /** Freshness TTL for top candidate lists (45 seconds, per Claude's 30-60s recommendation) */
  public static readonly SNAPSHOT_TTL_MS = 45_000;
  /** Retain pinned snapshot version slightly longer (2.5 min) so active multi-page scrollers read consistent pages */
  public static readonly VERSION_RETENTION_MS = 150_000;
  /** Number of top candidate cards cached per (cityBucket + saleType + listingType) group */
  public static readonly CANDIDATE_WINDOW_SIZE = 240;
  private static readonly MAX_GROUPS = 150;
  private static readonly MAX_PINNED_VERSIONS = 300;
  private static readonly USER_CITY_TTL_MS = 45_000;

  private readonly latestByGroup = new Map<string, CandidateSnapshot>();
  private readonly snapshotsByVersion = new Map<string, CandidateSnapshot>();
  private readonly userCityCache = new Map<
    string,
    { cityId: string | null; expiresAtMs: number }
  >();
  private versionSeq = 0;

  public getCachedUserCity(
    userId: string,
  ): { hit: true; cityId: string | null } | { hit: false } {
    const entry = this.userCityCache.get(userId);
    if (!entry) return { hit: false };
    if (Date.now() > entry.expiresAtMs) {
      this.userCityCache.delete(userId);
      return { hit: false };
    }
    return { hit: true, cityId: entry.cityId };
  }

  public setCachedUserCity(userId: string, cityId: string | null): void {
    if (this.userCityCache.size >= 1000) {
      const oldestKey = this.userCityCache.keys().next().value;
      if (oldestKey) this.userCityCache.delete(oldestKey);
    }
    this.userCityCache.set(userId, {
      cityId,
      expiresAtMs: Date.now() + FeedCacheService.USER_CITY_TTL_MS,
    });
  }

  public getFreshGroupSnapshot<T = any>(
    groupKey: string,
  ): CandidateSnapshot<T> | null {
    const snap = this.latestByGroup.get(groupKey);
    if (!snap) return null;
    if (Date.now() > snap.expiresAtMs) {
      this.latestByGroup.delete(groupKey);
      return null;
    }
    // Refresh insertion order for simple LRU
    this.latestByGroup.delete(groupKey);
    this.latestByGroup.set(groupKey, snap);
    return snap as CandidateSnapshot<T>;
  }

  public getPinnedVersionSnapshot<T = any>(
    version: string,
    expectedGroupKey: string,
  ): CandidateSnapshot<T> | null {
    const snap = this.snapshotsByVersion.get(version);
    if (!snap || snap.groupKey !== expectedGroupKey) return null;
    if (Date.now() > snap.retainUntilMs) {
      this.snapshotsByVersion.delete(version);
      return null;
    }
    return snap as CandidateSnapshot<T>;
  }

  public storeGroupSnapshot<T = any>(params: {
    groupKey: string;
    items: T[];
    itemPhases: Array<1 | 2>;
    hasMoreBeyondSnapshot: boolean;
    nextPhaseAfterSnapshot: 1 | 2;
  }): CandidateSnapshot<T> {
    const now = Date.now();
    this.versionSeq = (this.versionSeq + 1) % 1_000_000;
    const version = `v${now.toString(36)}_${this.versionSeq.toString(36)}`;

    const snapshot: CandidateSnapshot<T> = {
      version,
      groupKey: params.groupKey,
      items: params.items,
      itemPhases: params.itemPhases,
      hasMoreBeyondSnapshot: params.hasMoreBeyondSnapshot,
      nextPhaseAfterSnapshot: params.nextPhaseAfterSnapshot,
      createdAtMs: now,
      expiresAtMs: now + FeedCacheService.SNAPSHOT_TTL_MS,
      retainUntilMs: now + FeedCacheService.VERSION_RETENTION_MS,
    };

    if (this.latestByGroup.size >= FeedCacheService.MAX_GROUPS) {
      const oldestGroup = this.latestByGroup.keys().next().value;
      if (oldestGroup) this.latestByGroup.delete(oldestGroup);
    }
    this.latestByGroup.set(params.groupKey, snapshot);

    this.evictExpiredVersions(now);
    if (this.snapshotsByVersion.size >= FeedCacheService.MAX_PINNED_VERSIONS) {
      const oldestVer = this.snapshotsByVersion.keys().next().value;
      if (oldestVer) this.snapshotsByVersion.delete(oldestVer);
    }
    this.snapshotsByVersion.set(version, snapshot);

    return snapshot;
  }

  private evictExpiredVersions(now: number): void {
    for (const [ver, snap] of this.snapshotsByVersion.entries()) {
      if (now > snap.retainUntilMs) {
        this.snapshotsByVersion.delete(ver);
      } else {
        // Map iterates in insertion order; once we see a non-expired one we can stop
        break;
      }
    }
  }
}
