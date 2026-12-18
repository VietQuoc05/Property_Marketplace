-- CreateEnum
CREATE TYPE "ForumPostStatus" AS ENUM ('PENDING_REVIEW', 'PUBLISHED', 'REJECTED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'FORUM_POST_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'FORUM_POST_REJECTED';

-- AlterTable: Backfill existing forum posts as PUBLISHED, then set default to PENDING_REVIEW for new posts
ALTER TABLE "ForumPost" ADD COLUMN "status" "ForumPostStatus" NOT NULL DEFAULT 'PUBLISHED';
ALTER TABLE "ForumPost" ALTER COLUMN "status" SET DEFAULT 'PENDING_REVIEW';

-- CreateTable
CREATE TABLE "ForumPostModeration" (
    "id" TEXT NOT NULL,
    "forumPostId" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "intent" TEXT,
    "titleDescriptionMatch" BOOLEAN NOT NULL DEFAULT true,
    "communityViolation" BOOLEAN NOT NULL DEFAULT false,
    "reasons" TEXT[],
    "rawResponse" JSONB,
    "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ForumPostModeration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ForumPostModeration_forumPostId_key" ON "ForumPostModeration"("forumPostId");

-- CreateIndex
CREATE INDEX "ForumPostModeration_forumPostId_idx" ON "ForumPostModeration"("forumPostId");

-- CreateIndex
CREATE INDEX "ForumPostModeration_decision_idx" ON "ForumPostModeration"("decision");

-- CreateIndex
CREATE INDEX "ForumPost_status_idx" ON "ForumPost"("status");

-- AddForeignKey
ALTER TABLE "ForumPostModeration" ADD CONSTRAINT "ForumPostModeration_forumPostId_fkey" FOREIGN KEY ("forumPostId") REFERENCES "ForumPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;
