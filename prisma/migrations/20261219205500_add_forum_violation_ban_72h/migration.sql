-- AlterTable User: add forumBannedUntil for 72h forum posting ban after 3 violations in 72h
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "forumBannedUntil" TIMESTAMP(3);

-- Sync lastForumPostAt to only reflect PUBLISHED forum posts (so rejected posts do not trigger 24h cooldown)
UPDATE "User" u
SET "lastForumPostAt" = (
  SELECT MAX(fp."createdAt")
  FROM "ForumPost" fp
  WHERE fp."userId" = u."id" AND fp."status" = 'PUBLISHED'
);

-- CreateTable ForumViolation (persists forum violations in 72h rolling window even if post is deleted)
CREATE TABLE IF NOT EXISTS "ForumViolation" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "forumPostId" TEXT,
  "reasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ForumViolation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ForumViolation_userId_createdAt_idx" ON "ForumViolation"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "ForumViolation_forumPostId_idx" ON "ForumViolation"("forumPostId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ForumViolation_userId_fkey'
  ) THEN
    ALTER TABLE "ForumViolation"
      ADD CONSTRAINT "ForumViolation_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
