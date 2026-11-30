import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';
import { Role } from './generated/prisma/enums.js';
import { ensureDemoOffers } from './seed-offers-core.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file.
}

/**
 * Adds the four demo offers (and the COAST10 promotion) to this database, as
 * the super administrator. Safe to run again: offers are found by slug and
 * updated in place. Unlike `seed:demo` it may run on the hosted demo server,
 * but it refuses NODE_ENV=production unless SEED_OFFERS_ALLOW=1.
 *
 *   npm run seed:offers
 */
if (
  process.env.NODE_ENV === 'production' &&
  process.env.SEED_OFFERS_ALLOW !== '1'
) {
  throw new Error(
    'Refusing to seed offers in production. Set SEED_OFFERS_ALLOW=1 to allow it.',
  );
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString:
      process.env.MIGRATION_DATABASE_URL ||
      (process.env.DATABASE_URL as string),
  }),
});

try {
  const admin =
    (await prisma.user.findUnique({
      where: { email: 'admin@demo.flyviman.test' },
    })) ??
    (await prisma.user.findFirst({
      where: { role: Role.SUPER_ADMIN },
      orderBy: { createdAt: 'asc' },
    }));
  if (!admin)
    throw new Error('No super administrator exists. Run db:seed first.');
  console.log(`offers ready: ${await ensureDemoOffers(prisma, admin.id)}`);
} finally {
  await prisma.$disconnect();
}
