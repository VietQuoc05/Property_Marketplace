-- 1. Try enabling unaccent and pg_trgm extensions for fast Vietnamese text search (graceful no-op if lacking superuser privileges)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS unaccent;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 2. Add precomputed monotonic Hacker News epoch rankScore column on Listing
-- Formula: signed_ln(1 + |interactionScore|) * 4.0 + (extract(epoch from createdAt) - 1704067200) / 43200.0
ALTER TABLE "Listing" ADD COLUMN IF NOT EXISTS "rankScore" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- 3. Backfill rankScore for all existing listings
UPDATE "Listing"
SET "rankScore" =
  (CASE
    WHEN "interactionScore" >= 0 THEN LN(1.0 + "interactionScore"::DOUBLE PRECISION) * 4.0
    ELSE -LN(1.0 + ABS("interactionScore"::DOUBLE PRECISION)) * 4.0
  END)
  + ((EXTRACT(EPOCH FROM "createdAt") - 1704067200.0) / 43200.0);

-- 4. Partial Composite B-Tree Indexes (WHERE status = 'PUBLISHED') for O(log N) keyset cursor feed queries
CREATE INDEX IF NOT EXISTS "idx_listing_feed_global_published"
  ON "Listing" ("rankScore" DESC, "id" DESC)
  WHERE "status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "idx_listing_feed_city_published"
  ON "Listing" ("cityId", "rankScore" DESC, "id" DESC)
  WHERE "status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "idx_listing_feed_city_sale_type_published"
  ON "Listing" ("cityId", "saleType", "listingType", "rankScore" DESC, "id" DESC)
  WHERE "status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "idx_listing_feed_sale_type_published"
  ON "Listing" ("saleType", "listingType", "rankScore" DESC, "id" DESC)
  WHERE "status" = 'PUBLISHED';

-- 5. Optional GIN trigram index on title for published listings (if pg_trgm was enabled)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS "idx_listing_title_trgm_published" ON "Listing" USING GIN ("title" gin_trgm_ops) WHERE "status" = ''PUBLISHED''';
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
