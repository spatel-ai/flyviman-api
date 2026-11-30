-- DropIndex
DROP INDEX "ContentItem_kind_publishedAt_startsAt_endsAt_idx";

-- DropIndex
DROP INDEX "ContentItem_imageFileId_idx";

-- CreateIndex
CREATE UNIQUE INDEX "ContentItem_imageFileId_key" ON "ContentItem"("imageFileId");

-- An offer's window runs forwards when both ends are set.
ALTER TABLE "ContentItem" ADD CONSTRAINT "ContentItem_window_forwards" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "endsAt" > "startsAt");
