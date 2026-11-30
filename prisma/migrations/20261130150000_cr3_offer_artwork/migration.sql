-- AlterTable
ALTER TABLE "ContentItem" ADD COLUMN "artwork" VARCHAR(32);

-- An offer's built-in illustration is one of the four the site draws.
ALTER TABLE "ContentItem" ADD CONSTRAINT "ContentItem_artwork_known" CHECK ("artwork" IS NULL OR "artwork" IN ('coast', 'mountains', 'empty-leg', 'skyline'));
