-- AlterEnum
ALTER TYPE "ContentKind" ADD VALUE 'OFFER';

-- AlterEnum
ALTER TYPE "FilePurpose" ADD VALUE 'MARKETING_IMAGE';

-- AlterTable
ALTER TABLE "ContentItem" ADD COLUMN     "ctaLabel" VARCHAR(40),
ADD COLUMN     "ctaPath" VARCHAR(200),
ADD COLUMN     "endsAt" TIMESTAMPTZ,
ADD COLUMN     "imageFileId" UUID,
ADD COLUMN     "promotionId" UUID,
ADD COLUMN     "startsAt" TIMESTAMPTZ;

-- CreateIndex
CREATE INDEX "ContentItem_kind_publishedAt_startsAt_endsAt_idx" ON "ContentItem"("kind", "publishedAt", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "ContentItem_imageFileId_idx" ON "ContentItem"("imageFileId");

-- CreateIndex
CREATE INDEX "ContentItem_promotionId_idx" ON "ContentItem"("promotionId");

-- AddForeignKey
ALTER TABLE "ContentItem" ADD CONSTRAINT "ContentItem_imageFileId_fkey" FOREIGN KEY ("imageFileId") REFERENCES "StoredFile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentItem" ADD CONSTRAINT "ContentItem_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "Promotion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
