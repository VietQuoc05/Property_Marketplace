-- CreateEnum ProfessionalScoreEventType
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ProfessionalScoreEventType') THEN
    CREATE TYPE "ProfessionalScoreEventType" AS ENUM (
      'DAILY_POST_APPROVED',
      'CONTACT_REQUEST_REPLY',
      'MODERATION_VIOLATION',
      'POSTING_BAN_72H'
    );
  END IF;
END $$;

-- AlterTable User: add professionalScore
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "professionalScore" INTEGER NOT NULL DEFAULT 0;

-- AlterTable Listing: add interactionScore
ALTER TABLE "Listing"
  ADD COLUMN IF NOT EXISTS "interactionScore" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "Listing_interactionScore_idx" ON "Listing"("interactionScore");

-- Backfill interactionScore on existing listings from interests, contact requests, and creator professionalScore
UPDATE "Listing" l
SET "interactionScore" =
  COALESCE(l."interestScore", 0) * 2
  + COALESCE((SELECT COUNT(*)::INTEGER FROM "ListingContactRequest" cr WHERE cr."listingId" = l."id"), 0) * 3
  + COALESCE((SELECT u."professionalScore" FROM "User" u WHERE u."id" = l."createdById"), 0);

-- CreateTable ProfessionalScoreLog
CREATE TABLE IF NOT EXISTS "ProfessionalScoreLog" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" "ProfessionalScoreEventType" NOT NULL,
  "pointsDelta" INTEGER NOT NULL,
  "scoreAfter" INTEGER NOT NULL,
  "dayKey" TEXT NOT NULL,
  "dedupeKey" TEXT,
  "reason" TEXT NOT NULL,
  "listingId" TEXT,
  "forumPostId" TEXT,
  "targetUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ProfessionalScoreLog_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProfessionalScoreLog_dedupeKey_key" ON "ProfessionalScoreLog"("dedupeKey");
CREATE INDEX IF NOT EXISTS "ProfessionalScoreLog_userId_dayKey_type_idx" ON "ProfessionalScoreLog"("userId", "dayKey", "type");
CREATE INDEX IF NOT EXISTS "ProfessionalScoreLog_userId_createdAt_idx" ON "ProfessionalScoreLog"("userId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ProfessionalScoreLog_userId_fkey'
  ) THEN
    ALTER TABLE "ProfessionalScoreLog"
      ADD CONSTRAINT "ProfessionalScoreLog_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
