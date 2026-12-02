-- AlterEnum
ALTER TYPE "public"."NotificationType" ADD VALUE 'LISTING_CONTACT_REQUEST';

-- CreateTable
CREATE TABLE "public"."ListingContactRequest" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListingContactRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ListingContactRequest_listingId_idx" ON "public"."ListingContactRequest"("listingId");

-- CreateIndex
CREATE INDEX "ListingContactRequest_userId_idx" ON "public"."ListingContactRequest"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingContactRequest_listingId_userId_key" ON "public"."ListingContactRequest"("listingId", "userId");

-- AddForeignKey
ALTER TABLE "public"."ListingContactRequest" ADD CONSTRAINT "ListingContactRequest_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "public"."Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ListingContactRequest" ADD CONSTRAINT "ListingContactRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
