-- AlterTable User: add listing posting ban timestamp and last forum post cooldown timestamp
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "listingBannedUntil" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastForumPostAt" TIMESTAMP(3);

-- CreateTable ListingViolation (persists violations in 72h rolling window even if listing is deleted)
CREATE TABLE IF NOT EXISTS "ListingViolation" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "listingId" TEXT,
  "reasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ListingViolation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ListingViolation_userId_createdAt_idx" ON "ListingViolation"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "ListingViolation_listingId_idx" ON "ListingViolation"("listingId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ListingViolation_userId_fkey'
  ) THEN
    ALTER TABLE "ListingViolation"
      ADD CONSTRAINT "ListingViolation_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
