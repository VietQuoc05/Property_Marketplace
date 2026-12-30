-- AlterEnum NotificationType: add UPDATE_LOCATION_REMINDER
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'UPDATE_LOCATION_REMINDER';

-- AlterTable User: add needsPhoneOnboarding flag for phone signup onboarding
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "needsPhoneOnboarding" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable Notification: add isDeletable flag for permanent system reminders
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "isDeletable" BOOLEAN NOT NULL DEFAULT true;
