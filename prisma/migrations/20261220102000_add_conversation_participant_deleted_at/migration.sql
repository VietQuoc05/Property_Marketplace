-- AlterTable ConversationParticipant: add per-user deletedAt timestamp for deleting chat history
ALTER TABLE "ConversationParticipant"
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
