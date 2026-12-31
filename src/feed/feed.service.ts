import { Injectable } from '@nestjs/common';
import {
  ListingAmenity,
  ListingSaleType,
  ListingStatus,
  Prisma,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { FeedQueryDto } from './dto/feed-query.dto';
import { CandidateSnapshot, FeedCacheService } from './feed-cache.service';

/**
 * Compact cursor token encoded as base64url JSON:
 * - p: phase (1 = user's preferred city, 2 = remaining cities or single-phase feed)
 * - s: last item's precomputed rankScore
 * - id: last item's UUID tie-breaker
 * - start: true when phase 1 ended cleanly at page boundary and next request begins at top of phase 2
 * - sp: search priority tier (1 = title, 2 = location, 3 = description) when query.search is active
 * - v / idx: pinned candidate cache snapshot version & next index for zero-drift scrolling within top 240 items
 */
interface FeedCursorPayload {
  p: 1 | 2;
  s?: number;
  id?: string;
  start?: boolean;
  sp?: number;
  v?: string;
  idx?: number;
}

/**
 * Slim column projection for Feed Cards:
 * Excludes heavy `description` text, `amenities`, `depositAmount`, `_count` correlated subqueries,
 * and private creator fields (`email`, `phone`, `bio`).
 */
const feedCardSelect = Prisma.validator<Prisma.ListingSelect>()({
  id: true,
  createdById: true,
  title: true,
  listingType: true,
  saleType: true,
  size: true,
  monthlyRent: true,
  salePrice: true,
  isDealable: true,
  wc: true,
  br: true,
  status: true,
  cityId: true,
  districtId: true,
  wardId: true,
  interestScore: true,
  interactionScore: true,
  rankScore: true,
  createdAt: true,
  city: { select: { id: true, name: true } },
  district: { select: { id: true, name: true } },
  ward: { select: { id: true, name: true } },
  images: {
    select: { id: true, imageUrl: true },
    orderBy: { createdAt: 'asc' },
  },
  createdBy: {
    select: {
      id: true,
      fullName: true,
      avatarUrl: true,
      professionalScore: true,
    },
  },
});

type FeedCardRow = Prisma.ListingGetPayload<{ select: typeof feedCardSelect }>;

@Injectable()
export class FeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly feedCache: FeedCacheService,
  ) {}

  private encodeCursor(payload: FeedCursorPayload): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }

  private decodeCursor(raw?: string): FeedCursorPayload | null {
    if (!raw?.trim()) return null;
    try {
      const json = Buffer.from(raw.trim(), 'base64url').toString('utf8');
      const parsed = JSON.parse(json);
      if (parsed && (parsed.p === 1 || parsed.p === 2)) {
        return parsed as FeedCursorPayload;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async resolveUserCityId(
    userId?: string | null,
  ): Promise<string | null> {
    if (!userId) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { cityId: true },
    });
    return user?.cityId ?? null;
  }

  private buildBaseWhere(
    query: FeedQueryDto,
    amenities?: ListingAmenity[],
  ): Prisma.ListingWhereInput {
    const where: Prisma.ListingWhereInput = {
      status: query.status ?? ListingStatus.PUBLISHED,
    };

    if (query.listingType) where.listingType = query.listingType;
    if (query.saleType) where.saleType = query.saleType;
    if (query.cityId) where.cityId = query.cityId;
    if (query.districtId) where.districtId = query.districtId;
    if (query.wardId) where.wardId = query.wardId;

    if (amenities && amenities.length > 0) {
      where.amenities = { hasEvery: amenities };
    }

    if (query.size || query.minSize || query.maxSize) {
      where.size = {};
      if (query.size) where.size.equals = Number(query.size);
      if (query.minSize) where.size.gte = Number(query.minSize);
      if (query.maxSize) where.size.lte = Number(query.maxSize);
    }

    if (query.minPrice || query.maxPrice) {
      const minP = query.minPrice ? Number(query.minPrice) : undefined;
      const maxP = query.maxPrice ? Number(query.maxPrice) : undefined;

      if (query.saleType === ListingSaleType.RENT) {
        where.monthlyRent = {
          ...(minP != null ? { gte: minP } : {}),
          ...(maxP != null ? { lte: maxP } : {}),
        };
      } else if (query.saleType === ListingSaleType.SALE) {
        where.salePrice = {
          ...(minP != null ? { gte: minP } : {}),
          ...(maxP != null ? { lte: maxP } : {}),
        };
      } else {
        const rentCond: Prisma.DecimalNullableFilter = {
          ...(minP != null ? { gte: minP } : {}),
          ...(maxP != null ? { lte: maxP } : {}),
        };
        const saleCond: Prisma.DecimalNullableFilter = {
          ...(minP != null ? { gte: minP } : {}),
          ...(maxP != null ? { lte: maxP } : {}),
        };
        where.AND = [
          ...(Array.isArray(where.AND)
            ? where.AND
            : where.AND
              ? [where.AND]
              : []),
          { OR: [{ monthlyRent: rentCond }, { salePrice: saleCond }] },
        ];
      }
    }

    if (query.minRent || query.maxRent) {
      where.monthlyRent = {
        ...((where.monthlyRent as Prisma.DecimalNullableFilter) || {}),
        ...(query.minRent ? { gte: Number(query.minRent) } : {}),
        ...(query.maxRent ? { lte: Number(query.maxRent) } : {}),
      };
    }

    if (query.minSalePrice || query.maxSalePrice) {
      where.salePrice = {
        ...((where.salePrice as Prisma.DecimalNullableFilter) || {}),
        ...(query.minSalePrice ? { gte: Number(query.minSalePrice) } : {}),
        ...(query.maxSalePrice ? { lte: Number(query.maxSalePrice) } : {}),
      };
    }

    if (query.minWc || query.maxWc) {
      where.wc = {};
      if (query.minWc) where.wc.gte = Number(query.minWc);
      if (query.maxWc) where.wc.lte = Number(query.maxWc);
    }

    if (query.minBr || query.maxBr) {
      where.br = {};
      if (query.minBr) where.br.gte = Number(query.minBr);
      if (query.maxBr) where.br.lte = Number(query.maxBr);
    }

    return where;
  }

  /**
   * Determines whether this feed request belongs to a high-traffic cacheable group:
   * standard PUBLISHED feed filtered only by (cityId / preferredCityId, saleType, listingType).
   */
  private getCacheGroupKey(
    query: FeedQueryDto,
    userCityId: string | null,
    amenities?: ListingAmenity[],
  ): string | null {
    if (
      (query.status && query.status !== ListingStatus.PUBLISHED) ||
      query.search?.trim() ||
      query.districtId ||
      query.wardId ||
      (amenities && amenities.length > 0) ||
      query.size ||
      query.minSize ||
      query.maxSize ||
      query.minPrice ||
      query.maxPrice ||
      query.minRent ||
      query.maxRent ||
      query.minSalePrice ||
      query.maxSalePrice ||
      query.minWc ||
      query.maxWc ||
      query.minBr ||
      query.maxBr
    ) {
      return null;
    }

    const cityPart = query.cityId
      ? `strict:${query.cityId}`
      : userCityId
        ? `pref:${userCityId}`
        : 'global';
    const salePart = query.saleType || 'ALL';
    const typePart = query.listingType || 'ALL';

    return `feed:${cityPart}|sale:${salePart}|type:${typePart}`;
  }

  private withKeysetAfter(
    baseWhere: Prisma.ListingWhereInput,
    cursor: FeedCursorPayload | null,
  ): Prisma.ListingWhereInput {
    if (
      !cursor ||
      cursor.start ||
      typeof cursor.s !== 'number' ||
      !cursor.id
    ) {
      return baseWhere;
    }

    const keysetCond: Prisma.ListingWhereInput = {
      OR: [
        { rankScore: { lt: cursor.s } },
        { rankScore: cursor.s, id: { lt: cursor.id } },
      ],
    };

    return {
      AND: [baseWhere, keysetCond],
    };
  }

  /**
   * Populates the top-240 candidate snapshot for a common group `(cityBucket, saleType, listingType)`
   * using Partial B-Tree Index Scans (`WHERE status = 'PUBLISHED'`, `ORDER BY rankScore DESC, id DESC`).
   */
  private async loadCandidateSnapshot(
    groupKey: string,
    baseWhere: Prisma.ListingWhereInput,
    preferredCityId: string | null,
  ): Promise<CandidateSnapshot<FeedCardRow>> {
    const windowSize = FeedCacheService.CANDIDATE_WINDOW_SIZE;
    const orderBy: Prisma.ListingOrderByWithRelationInput[] = [
      { rankScore: 'desc' },
      { id: 'desc' },
    ];

    if (!preferredCityId) {
      const rows = await this.prisma.listing.findMany({
        where: baseWhere,
        select: feedCardSelect,
        orderBy,
        take: windowSize + 1,
      });
      const hasMore = rows.length > windowSize;
      const items = hasMore ? rows.slice(0, windowSize) : rows;
      return this.feedCache.storeGroupSnapshot({
        groupKey,
        items,
        itemPhases: items.map(() => 2),
        hasMoreBeyondSnapshot: hasMore,
        nextPhaseAfterSnapshot: 2,
      });
    }

    // Two-phase candidate population: Phase 1 (user's preferred city) -> Phase 2 (other cities)
    const phase1Where: Prisma.ListingWhereInput = {
      ...baseWhere,
      cityId: preferredCityId,
    };
    const phase1Rows = await this.prisma.listing.findMany({
      where: phase1Where,
      select: feedCardSelect,
      orderBy,
      take: windowSize + 1,
    });

    if (phase1Rows.length > windowSize) {
      const items = phase1Rows.slice(0, windowSize);
      return this.feedCache.storeGroupSnapshot({
        groupKey,
        items,
        itemPhases: items.map(() => 1),
        hasMoreBeyondSnapshot: true,
        nextPhaseAfterSnapshot: 1,
      });
    }

    const remainingPlusOne = windowSize - phase1Rows.length + 1;
    const phase2Where: Prisma.ListingWhereInput = {
      ...baseWhere,
      cityId: { not: preferredCityId },
    };
    const phase2Rows = await this.prisma.listing.findMany({
      where: phase2Where,
      select: feedCardSelect,
      orderBy,
      take: remainingPlusOne,
    });

    const combinedCount = phase1Rows.length + phase2Rows.length;
    const hasMore = combinedCount > windowSize;
    const trimmedPhase2 = hasMore
      ? phase2Rows.slice(0, windowSize - phase1Rows.length)
      : phase2Rows;

    const items = [...phase1Rows, ...trimmedPhase2];
    const itemPhases: Array<1 | 2> = [
      ...phase1Rows.map(() => 1 as const),
      ...trimmedPhase2.map(() => 2 as const),
    ];

    return this.feedCache.storeGroupSnapshot({
      groupKey,
      items,
      itemPhases,
      hasMoreBeyondSnapshot: hasMore,
      nextPhaseAfterSnapshot: trimmedPhase2.length > 0 ? 2 : 2,
    });
  }

  /**
   * Slices a page out of a cached CandidateSnapshot and encodes a dual-mode cursor:
   * - `v` + `idx` for instant zero-drift continuation from the same snapshot while within top 240 items
   * - `p` + `s` + `id` for seamless fallback to PostgreSQL Partial B-Tree Index once scrolling past item 240
   */
  private sliceFromSnapshot(
    snapshot: CandidateSnapshot<FeedCardRow>,
    startIndex: number,
    limit: number,
  ): {
    data: FeedCardRow[];
    hasMore: boolean;
    nextCursor: string | null;
  } | null {
    if (startIndex >= snapshot.items.length) {
      // Caller scrolled past the 240-item candidate window -> hand off to DB keyset cursor!
      return null;
    }

    const slice = snapshot.items.slice(startIndex, startIndex + limit);
    if (slice.length === 0) {
      return { data: [], hasMore: false, nextCursor: null };
    }

    const nextIdx = startIndex + slice.length;
    const lastIdx = nextIdx - 1;
    const lastItem = snapshot.items[lastIdx];
    const lastPhase = snapshot.itemPhases[lastIdx] ?? 2;

    if (nextIdx < snapshot.items.length) {
      return {
        data: slice,
        hasMore: true,
        nextCursor: this.encodeCursor({
          p: lastPhase,
          s: lastItem.rankScore,
          id: lastItem.id,
          v: snapshot.version,
          idx: nextIdx,
        }),
      };
    }

    // Reached exact end of cached 240-item window
    if (!snapshot.hasMoreBeyondSnapshot) {
      return {
        data: slice,
        hasMore: false,
        nextCursor: null,
      };
    }

    // Hand off seamlessly to PostgreSQL keyset cursor for item 241+
    const handoffCursor: FeedCursorPayload =
      lastPhase === 1 && snapshot.nextPhaseAfterSnapshot === 2
        ? { p: 2, start: true }
        : { p: lastPhase, s: lastItem.rankScore, id: lastItem.id };

    return {
      data: slice,
      hasMore: true,
      nextCursor: this.encodeCursor(handoffCursor),
    };
  }

  /**
   * Direct Two-Phase Keyset Cursor query on PostgreSQL Partial Composite Indexes
   * (`LIMIT + 1`, zero `COUNT(*)`, zero `OFFSET`).
   */
  private async queryTwoPhaseKeysetFromDb(params: {
    baseWhere: Prisma.ListingWhereInput;
    preferredCityId: string | null;
    cursor: FeedCursorPayload | null;
    limit: number;
  }): Promise<{
    data: FeedCardRow[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const { baseWhere, preferredCityId, cursor, limit } = params;
    const orderBy: Prisma.ListingOrderByWithRelationInput[] = [
      { rankScore: 'desc' },
      { id: 'desc' },
    ];

    // Single-phase query (guest, no preferredCityId, or explicit cityId filter)
    if (!preferredCityId) {
      const rows = await this.prisma.listing.findMany({
        where: this.withKeysetAfter(baseWhere, cursor),
        select: feedCardSelect,
        orderBy,
        take: limit + 1,
      });

      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      const last = data[data.length - 1];

      return {
        data,
        hasMore,
        nextCursor:
          hasMore && last
            ? this.encodeCursor({ p: 2, s: last.rankScore, id: last.id })
            : null,
      };
    }

    // Two-phase query: Phase 1 (cityId = preferredCityId) -> Phase 2 (cityId != preferredCityId)
    const currentPhase: 1 | 2 = cursor ? cursor.p : 1;

    if (currentPhase === 1) {
      const phase1Base: Prisma.ListingWhereInput = {
        ...baseWhere,
        cityId: preferredCityId,
      };
      const phase1Rows = await this.prisma.listing.findMany({
        where: this.withKeysetAfter(phase1Base, cursor),
        select: feedCardSelect,
        orderBy,
        take: limit + 1,
      });

      if (phase1Rows.length > limit) {
        const data = phase1Rows.slice(0, limit);
        const last = data[data.length - 1];
        return {
          data,
          hasMore: true,
          nextCursor: this.encodeCursor({
            p: 1,
            s: last.rankScore,
            id: last.id,
          }),
        };
      }

      // Phase 1 exhausted -> bridge seamlessly into Phase 2 for remaining slots + 1 probe row
      const remainingPlusOne = limit - phase1Rows.length + 1;
      const phase2Base: Prisma.ListingWhereInput = {
        ...baseWhere,
        cityId: { not: preferredCityId },
      };
      const phase2Rows = await this.prisma.listing.findMany({
        where: phase2Base,
        select: feedCardSelect,
        orderBy,
        take: remainingPlusOne,
      });

      const combined = [...phase1Rows, ...phase2Rows];
      const hasMore = combined.length > limit;
      const data = hasMore ? combined.slice(0, limit) : combined;

      if (!hasMore || data.length === 0) {
        return { data, hasMore: false, nextCursor: null };
      }

      const usedFromPhase2 = data.length - phase1Rows.length;
      if (usedFromPhase2 === 0) {
        // Phase 1 filled exact `limit` items and Phase 2 has at least 1 probe item waiting!
        return {
          data,
          hasMore: true,
          nextCursor: this.encodeCursor({ p: 2, start: true }),
        };
      }

      const last = data[data.length - 1];
      return {
        data,
        hasMore: true,
        nextCursor: this.encodeCursor({
          p: 2,
          s: last.rankScore,
          id: last.id,
        }),
      };
    }

    // Already in Phase 2
    const phase2Base: Prisma.ListingWhereInput = {
      ...baseWhere,
      cityId: { not: preferredCityId },
    };
    const phase2Rows = await this.prisma.listing.findMany({
      where: this.withKeysetAfter(phase2Base, cursor),
      select: feedCardSelect,
      orderBy,
      take: limit + 1,
    });

    const hasMore = phase2Rows.length > limit;
    const data = hasMore ? phase2Rows.slice(0, limit) : phase2Rows;
    const last = data[data.length - 1];

    return {
      data,
      hasMore,
      nextCursor:
        hasMore && last
          ? this.encodeCursor({ p: 2, s: last.rankScore, id: last.id })
          : null,
    };
  }

  /**
   * Executes search priority ranking + keyset cursor directly inside PostgreSQL
   * (1: title match, 2: city/district/ward match, 3: description match),
   * returning at most `limit + 1` IDs without loading thousands of rows into Node.js memory.
   */
  private async querySearchFromDb(params: {
    query: FeedQueryDto;
    amenities?: ListingAmenity[];
    cursor: FeedCursorPayload | null;
    limit: number;
    legacySkip?: number;
  }): Promise<{
    data: FeedCardRow[];
    hasMore: boolean;
    nextCursor: string | null;
    total?: number;
  }> {
    const { query, amenities, cursor, limit, legacySkip } = params;
    const searchRaw = (query.search || '').trim();
    const pattern = `%${searchRaw}%`;
    const statusVal = query.status ?? ListingStatus.PUBLISHED;

    const conditions: Prisma.Sql[] = [
      Prisma.sql`l."status"::text = ${statusVal}`,
      Prisma.sql`(
        l."title" ILIKE ${pattern}
        OR c."name" ILIKE ${pattern}
        OR COALESCE(d."name", '') ILIKE ${pattern}
        OR COALESCE(w."name", '') ILIKE ${pattern}
        OR COALESCE(l."description", '') ILIKE ${pattern}
      )`,
    ];

    if (query.listingType) {
      conditions.push(Prisma.sql`l."listingType"::text = ${query.listingType}`);
    }
    if (query.saleType) {
      conditions.push(Prisma.sql`l."saleType"::text = ${query.saleType}`);
    }
    if (query.cityId) {
      conditions.push(Prisma.sql`l."cityId" = ${query.cityId}`);
    }
    if (query.districtId) {
      conditions.push(Prisma.sql`l."districtId" = ${query.districtId}`);
    }
    if (query.wardId) {
      conditions.push(Prisma.sql`l."wardId" = ${query.wardId}`);
    }
    if (amenities && amenities.length > 0) {
      const arr = amenities.map((a) => String(a));
      conditions.push(
        Prisma.sql`l."amenities"::text[] @> ${arr}::text[]`,
      );
    }
    if (query.size) {
      conditions.push(Prisma.sql`l."size" = ${Number(query.size)}`);
    }
    if (query.minSize) {
      conditions.push(Prisma.sql`l."size" >= ${Number(query.minSize)}`);
    }
    if (query.maxSize) {
      conditions.push(Prisma.sql`l."size" <= ${Number(query.maxSize)}`);
    }
    if (query.minBr) {
      conditions.push(Prisma.sql`l."br" >= ${Number(query.minBr)}`);
    }
    if (query.maxBr) {
      conditions.push(Prisma.sql`l."br" <= ${Number(query.maxBr)}`);
    }
    if (query.minWc) {
      conditions.push(Prisma.sql`l."wc" >= ${Number(query.minWc)}`);
    }
    if (query.maxWc) {
      conditions.push(Prisma.sql`l."wc" <= ${Number(query.maxWc)}`);
    }

    const effMinRent = query.minRent
      ? Number(query.minRent)
      : query.saleType === ListingSaleType.RENT && query.minPrice
        ? Number(query.minPrice)
        : undefined;
    const effMaxRent = query.maxRent
      ? Number(query.maxRent)
      : query.saleType === ListingSaleType.RENT && query.maxPrice
        ? Number(query.maxPrice)
        : undefined;
    const effMinSale = query.minSalePrice
      ? Number(query.minSalePrice)
      : query.saleType === ListingSaleType.SALE && query.minPrice
        ? Number(query.minPrice)
        : undefined;
    const effMaxSale = query.maxSalePrice
      ? Number(query.maxSalePrice)
      : query.saleType === ListingSaleType.SALE && query.maxPrice
        ? Number(query.maxPrice)
        : undefined;

    if (effMinRent != null) {
      conditions.push(Prisma.sql`l."monthlyRent" >= ${effMinRent}`);
    }
    if (effMaxRent != null) {
      conditions.push(Prisma.sql`l."monthlyRent" <= ${effMaxRent}`);
    }
    if (effMinSale != null) {
      conditions.push(Prisma.sql`l."salePrice" >= ${effMinSale}`);
    }
    if (effMaxSale != null) {
      conditions.push(Prisma.sql`l."salePrice" <= ${effMaxSale}`);
    }
    if (!query.saleType && (query.minPrice || query.maxPrice)) {
      const minP = query.minPrice ? Number(query.minPrice) : 0;
      const maxP = query.maxPrice ? Number(query.maxPrice) : Number.MAX_SAFE_INTEGER;
      conditions.push(
        Prisma.sql`(
          (l."monthlyRent" >= ${minP} AND l."monthlyRent" <= ${maxP})
          OR (l."salePrice" >= ${minP} AND l."salePrice" <= ${maxP})
        )`,
      );
    }

    const priorityExpr = Prisma.sql`
      CASE
        WHEN l."title" ILIKE ${pattern} THEN 1
        WHEN c."name" ILIKE ${pattern}
          OR COALESCE(d."name", '') ILIKE ${pattern}
          OR COALESCE(w."name", '') ILIKE ${pattern} THEN 2
        ELSE 3
      END
    `;

    const baseWhereSql = Prisma.join(conditions, ' AND ');

    const cursorFilterSql =
      cursor &&
      typeof cursor.sp === 'number' &&
      typeof cursor.s === 'number' &&
      cursor.id
        ? Prisma.sql`
            AND (
              (${priorityExpr}) > ${cursor.sp}
              OR ((${priorityExpr}) = ${cursor.sp} AND l."rankScore" < ${cursor.s})
              OR ((${priorityExpr}) = ${cursor.sp} AND l."rankScore" = ${cursor.s} AND l."id" < ${cursor.id})
            )
          `
        : Prisma.empty;

    const offsetSql =
      typeof legacySkip === 'number' && legacySkip > 0
        ? Prisma.sql`OFFSET ${legacySkip}`
        : Prisma.empty;

    const matchedRows = await this.prisma.$queryRaw<
      Array<{ id: string; sp: number; rankScore: number }>
    >(Prisma.sql`
      SELECT
        l."id",
        (${priorityExpr})::INTEGER AS sp,
        l."rankScore"
      FROM "Listing" l
      LEFT JOIN "City" c ON c."id" = l."cityId"
      LEFT JOIN "District" d ON d."id" = l."districtId"
      LEFT JOIN "Ward" w ON w."id" = l."wardId"
      WHERE ${baseWhereSql}
      ${cursorFilterSql}
      ORDER BY sp ASC, l."rankScore" DESC, l."id" DESC
      LIMIT ${limit + 1}
      ${offsetSql}
    `);

    let total: number | undefined = undefined;
    if (typeof legacySkip === 'number') {
      const countRes = await this.prisma.$queryRaw<Array<{ cnt: number }>>(
        Prisma.sql`
          SELECT COUNT(*)::INTEGER AS cnt
          FROM "Listing" l
          LEFT JOIN "City" c ON c."id" = l."cityId"
          LEFT JOIN "District" d ON d."id" = l."districtId"
          LEFT JOIN "Ward" w ON w."id" = l."wardId"
          WHERE ${baseWhereSql}
        `,
      );
      total = countRes[0]?.cnt ?? 0;
    }

    const hasMore = matchedRows.length > limit;
    const pageTuples = hasMore ? matchedRows.slice(0, limit) : matchedRows;

    if (pageTuples.length === 0) {
      return { data: [], hasMore: false, nextCursor: null, total };
    }

    const ids = pageTuples.map((r) => r.id);
    const hydrated = await this.prisma.listing.findMany({
      where: { id: { in: ids } },
      select: feedCardSelect,
    });
    const byId = new Map(hydrated.map((item) => [item.id, item]));
    const orderedData = ids
      .map((id) => byId.get(id))
      .filter((item): item is FeedCardRow => Boolean(item));

    const lastTuple = pageTuples[pageTuples.length - 1];
    const nextCursor =
      hasMore && lastTuple
        ? this.encodeCursor({
            p: 2,
            sp: lastTuple.sp,
            s: lastTuple.rankScore,
            id: lastTuple.id,
          })
        : null;

    return {
      data: orderedData,
      hasMore,
      nextCursor,
      total,
    };
  }

  async buildFeed(
    userId?: string | null,
    query: FeedQueryDto = {},
    amenities?: ListingAmenity[],
  ) {
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 12));
    const useCursorMode =
      query.cursorMode === '1' || Boolean(query.cursor?.trim());
    const parsedCursor = this.decodeCursor(query.cursor);

    const userCityId = await this.resolveUserCityId(userId);
    const preferredCityId = !query.cityId && userCityId ? userCityId : null;

    // 1. SQL-level Paginated Search Path (when text search keyword is provided)
    if (query.search?.trim()) {
      if (useCursorMode) {
        const res = await this.querySearchFromDb({
          query,
          amenities,
          cursor: parsedCursor,
          limit,
        });
        return {
          data: res.data,
          meta: {
            limit,
            hasMore: res.hasMore,
            nextCursor: res.nextCursor,
          },
        };
      }

      const page = Math.max(1, Number(query.page) || 1);
      const skip = (page - 1) * limit;
      const res = await this.querySearchFromDb({
        query,
        amenities,
        cursor: null,
        limit,
        legacySkip: skip,
      });
      const total = res.total ?? res.data.length;
      return {
        data: res.data,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
          hasMore: res.hasMore,
          nextCursor: res.nextCursor,
        },
      };
    }

    const baseWhere = this.buildBaseWhere(query, amenities);
    const cacheGroupKey = this.getCacheGroupKey(query, userCityId, amenities);

    // 2. Cursor Pagination Mode (Zero COUNT(*), Zero OFFSET, 45s Candidate Snapshot Cache + Partial B-Tree Index)
    if (useCursorMode) {
      if (cacheGroupKey) {
        // 2a. Continue reading from pinned snapshot version if within top 240 candidates
        if (parsedCursor?.v && typeof parsedCursor.idx === 'number') {
          const pinned = this.feedCache.getPinnedVersionSnapshot<FeedCardRow>(
            parsedCursor.v,
            cacheGroupKey,
          );
          if (pinned) {
            const sliced = this.sliceFromSnapshot(
              pinned,
              parsedCursor.idx,
              limit,
            );
            if (sliced) {
              return {
                data: sliced.data,
                meta: {
                  limit,
                  hasMore: sliced.hasMore,
                  nextCursor: sliced.nextCursor,
                },
              };
            }
          }
        }

        // 2b. Initial page (no cursor): serve from fresh 45s candidate snapshot (or populate it)
        if (!parsedCursor) {
          let snapshot =
            this.feedCache.getFreshGroupSnapshot<FeedCardRow>(cacheGroupKey);
          if (!snapshot) {
            snapshot = await this.loadCandidateSnapshot(
              cacheGroupKey,
              baseWhere,
              preferredCityId,
            );
          }
          const sliced = this.sliceFromSnapshot(snapshot, 0, limit);
          if (sliced) {
            return {
              data: sliced.data,
              meta: {
                limit,
                hasMore: sliced.hasMore,
                nextCursor: sliced.nextCursor,
              },
            };
          }
        }
      }

      // 2c. Deep scroll (>240 items), expired pinned snapshot, or multi-criteria filter -> Direct Partial Index Keyset Scan
      const dbRes = await this.queryTwoPhaseKeysetFromDb({
        baseWhere,
        preferredCityId,
        cursor: parsedCursor,
        limit,
      });

      return {
        data: dbRes.data,
        meta: {
          limit,
          hasMore: dbRes.hasMore,
          nextCursor: dbRes.nextCursor,
        },
      };
    }

    // 3. Legacy `page` Mode (Preserved for Flutter Mobile backward compatibility, powered by `rankScore` Partial Indexes)
    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;
    const orderBy: Prisma.ListingOrderByWithRelationInput[] = [
      { rankScore: 'desc' },
      { id: 'desc' },
    ];

    if (preferredCityId) {
      const preferredWhere: Prisma.ListingWhereInput = {
        ...baseWhere,
        cityId: preferredCityId,
      };
      const otherWhere: Prisma.ListingWhereInput = {
        ...baseWhere,
        cityId: { not: preferredCityId },
      };

      const [preferredCount, otherCount] = await Promise.all([
        this.prisma.listing.count({ where: preferredWhere }),
        this.prisma.listing.count({ where: otherWhere }),
      ]);
      const total = preferredCount + otherCount;

      const preferredTake =
        skip < preferredCount ? Math.min(limit, preferredCount - skip) : 0;
      const preferredSkip = skip < preferredCount ? skip : 0;
      const otherTake = limit - preferredTake;
      const otherSkip = otherTake > 0 ? Math.max(0, skip - preferredCount) : 0;

      const [preferredData, otherData] = await Promise.all([
        preferredTake > 0
          ? this.prisma.listing.findMany({
              where: preferredWhere,
              select: feedCardSelect,
              orderBy,
              skip: preferredSkip,
              take: preferredTake,
            })
          : Promise.resolve([]),
        otherTake > 0
          ? this.prisma.listing.findMany({
              where: otherWhere,
              select: feedCardSelect,
              orderBy,
              skip: otherSkip,
              take: otherTake,
            })
          : Promise.resolve([]),
      ]);

      const data = [...preferredData, ...otherData];
      const totalPages = Math.ceil(total / limit);
      return {
        data,
        meta: {
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages,
          nextCursor: null,
        },
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.listing.findMany({
        where: baseWhere,
        select: feedCardSelect,
        orderBy,
        skip,
        take: limit,
      }),
      this.prisma.listing.count({ where: baseWhere }),
    ]);

    const totalPages = Math.ceil(total / limit);
    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasMore: page < totalPages,
        nextCursor: null,
      },
    };
  }
}
