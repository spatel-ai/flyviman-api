-- AlterEnum
-- Short-notice pricing (CR-4). The platform rule that uses the value is
-- seeded (src/seed.ts): a new enum value cannot be used in the transaction
-- that adds it.
ALTER TYPE "PricingRuleType" ADD VALUE 'SHORT_NOTICE';
