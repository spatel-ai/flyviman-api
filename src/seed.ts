import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { type Prisma, PrismaClient } from './generated/prisma/client.js';
import {
  ContentKind,
  LocationType,
  Role,
  UserStatus,
} from './generated/prisma/enums.js';
import { DEFAULT_TEMPLATES } from './modules/notifications/templates.js';
import {
  DEFAULT_CATEGORY_CONFIG,
  DEFAULT_REGION,
} from './modules/configuration/category-config.js';
import { hashPassword, PASSWORD_MIN_LENGTH } from './common/crypto/password.js';

// A local .env when there is one (Node's own loader); hosts set variables
// directly.
try {
  process.loadEnvFile();
} catch {
  // No .env file.
}

/** A demo password on a shared host must resist guessing (D-064). */
const DEMO_PASSWORD_MIN_LENGTH = 24;

/**
 * Creates the accounts the platform cannot be used without. Safe to run more
 * than once: existing accounts are left alone, passwords included.
 *
 *   npm run db:seed
 */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. See .env.example.`);
  return value;
}

/** On a shared host every seeded password must resist guessing (D-064). */
const SHARED_HOST_PASSWORD_MIN_LENGTH = 24;

function password(name: string): string {
  const value = required(name);
  const minimum =
    process.env.NODE_ENV === 'production'
      ? SHARED_HOST_PASSWORD_MIN_LENGTH
      : PASSWORD_MIN_LENGTH;
  if (value.length < minimum) {
    throw new Error(`${name} must be at least ${minimum} characters.`);
  }
  return value;
}

// The seed runs as the owner, like the migrations, when the API itself
// connects as the restricted role.
const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString:
      process.env.MIGRATION_DATABASE_URL || required('DATABASE_URL'),
  }),
});

async function ensureUser(
  email: string,
  role: Role,
  plain: string,
  status: UserStatus = UserStatus.ACTIVE,
) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`exists   ${role.padEnd(14)} ${email}`);
    return;
  }
  await prisma.user.create({
    data: {
      email,
      role,
      status,
      suspendedBy: status === UserStatus.SUSPENDED ? 'PLATFORM' : null,
      passwordHash: await hashPassword(plain),
      emailVerifiedAt: new Date(),
    },
  });
  console.log(`created  ${role.padEnd(14)} ${email}`);
}

/**
 * Placeholder policies so registration can record consent. The wording must
 * be replaced after legal review (docs/architecture/security-rbac.md).
 */
const POLICIES = [
  {
    slug: 'terms',
    title: 'Terms of use',
    body: 'Placeholder terms of use, pending legal review.\n\nFlyviman is a marketplace that connects customers with aviation operators. Estimates are not confirmed prices. A booking is confirmed only when Flyviman says so in writing.',
  },
  {
    slug: 'privacy',
    title: 'Privacy policy',
    body: 'Placeholder privacy policy, pending legal review.\n\nWe collect the details needed to arrange your travel and share them only with the operator fulfilling your booking.',
  },
];
const POLICY_VERSION = '2026-11-11';
const SEEDED_OPERATOR_NAME = 'Local Test Aviation Private Limited';

async function ensureContent() {
  for (const policy of POLICIES) {
    const key = { kind: ContentKind.POLICY, slug: policy.slug };
    if (await prisma.contentItem.findUnique({ where: { kind_slug: key } })) {
      continue;
    }
    await prisma.contentItem.create({
      data: {
        ...key,
        title: policy.title,
        body: policy.body,
        version: POLICY_VERSION,
        publishedAt: new Date(),
      },
    });
    console.log(`created  policy         ${policy.slug}`);
  }
  for (const template of DEFAULT_TEMPLATES) {
    const key = { key: template.key, channel: template.channel };
    if (
      await prisma.notificationTemplate.findUnique({
        where: { key_channel: key },
      })
    ) {
      continue;
    }
    await prisma.notificationTemplate.create({
      data: { ...key, subject: template.subject ?? null, body: template.body },
    });
  }
}

interface SeedLocation {
  externalRef: string;
  type: LocationType;
  name: string;
  iata: string | null;
  icao: string | null;
  city: string | null;
  state: string | null;
  country: string;
  latitude: number;
  longitude: number;
  timeZone: string;
  capabilities: Prisma.InputJsonObject;
}

/**
 * Reference airports and heliports (OurAirports, built by
 * scripts/build-locations.mjs). Rows already present are left alone, so
 * changes made by operations are never overwritten.
 */
async function ensureLocations() {
  const file = path.resolve(
    import.meta.dirname,
    '../prisma/data/locations-in.json',
  );
  const { locations } = JSON.parse(await readFile(file, 'utf8')) as {
    locations: SeedLocation[];
  };
  const existing = new Set(
    (
      await prisma.location.findMany({
        where: { externalRef: { not: null } },
        select: { externalRef: true },
      })
    ).map((row) => row.externalRef),
  );
  const missing = locations.filter(
    (location) => !existing.has(location.externalRef),
  );
  if (missing.length === 0) return;
  const { count } = await prisma.location.createMany({
    data: missing,
    skipDuplicates: true,
  });
  console.log(`created  locations      ${count}`);
}

/**
 * Booking mode and payment model per category: the assumed defaults of open
 * decisions 5 and 7. Rows already present are left alone, so changes made by
 * administrators are never overwritten.
 */
async function ensureCategoryConfig() {
  const { count } = await prisma.serviceCategoryConfig.createMany({
    data: Object.entries(DEFAULT_CATEGORY_CONFIG).map(
      ([category, setting]) => ({
        category: category as keyof typeof DEFAULT_CATEGORY_CONFIG,
        region: DEFAULT_REGION,
        ...setting,
      }),
    ),
    skipDuplicates: true,
  });
  if (count > 0) console.log(`created  category configs ${count}`);
}

async function ensureCustomerProfile(email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  await prisma.customerProfile.upsert({
    where: { userId: user.id },
    create: { userId: user.id, firstName: 'Local', lastName: 'Customer' },
    update: {},
  });
}

/**
 * Platform pricing rules (M5). Placeholders until finance enters the real
 * commission and tax (open decisions 6 and 13); each is created only when
 * no platform rule of its type exists, so finance's changes are kept.
 */
const PLATFORM_RULES: { type: string; config: Prisma.InputJsonValue }[] = [
  { type: 'COMMISSION', config: { percent: 10, mode: 'ADD_ON' } },
  { type: 'TAX', config: { name: 'GST', percent: 18 } },
  { type: 'ROUTING_FACTOR', config: { factor: 1.08 } },
  { type: 'TIME_ALLOWANCE', config: { minutes: 15 } },
  { type: 'MIN_BILLABLE_HOURS', config: { hours: 1 } },
  { type: 'POSITIONING', config: { rateFactor: 0.8, freeWithinKm: 50 } },
  { type: 'VALIDITY', config: { minutes: 60 } },
  // Short-notice pricing (CR-4), on by default: 14+ days 1.0, 10-13 1.2,
  // 7-9 1.3, 4-6 1.4, 2-3 1.5, tomorrow 1.8, the same day 2.0.
  {
    type: 'SHORT_NOTICE',
    config: {
      enabled: true,
      steps: [
        { minDays: 14, factor: 1 },
        { minDays: 10, factor: 1.2 },
        { minDays: 7, factor: 1.3 },
        { minDays: 4, factor: 1.4 },
        { minDays: 2, factor: 1.5 },
        { minDays: 1, factor: 1.8 },
        { minDays: 0, factor: 2 },
      ],
    },
  },
];

async function ensurePricingRules() {
  for (const { type, config } of PLATFORM_RULES) {
    const existing = await prisma.pricingRule.findFirst({
      where: { scope: 'PLATFORM', type: type as never },
      select: { id: true },
    });
    if (existing) continue;
    const created = await prisma.pricingRule.create({
      data: { scope: 'PLATFORM', type: type as never, config },
    });
    // The short-notice curve changes what customers pay (CR-4): its
    // creation is audited, by the system (no actor), like any rule change.
    if (type === 'SHORT_NOTICE') {
      await prisma.auditLog.create({
        data: {
          actorId: null,
          actorRole: null,
          action: 'pricing_rule.create',
          entityType: 'PricingRule',
          entityId: created.id,
          reason: 'Default short-notice curve',
          after: {
            type,
            scope: 'PLATFORM',
            scopeRef: null,
            version: created.version,
            config,
          },
        },
      });
    }
    console.log(`created  pricing rule   ${type}`);
  }
}

/** A draft organisation for the local operator administrator. */
async function ensureOperator(email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  if (await prisma.operatorMember.findUnique({ where: { userId: user.id } })) {
    return;
  }
  const operator = await prisma.operator.create({
    data: {
      legalName: SEEDED_OPERATOR_NAME,
      contactName: 'Local Operator',
      contactEmail: email,
    },
  });
  await prisma.operatorMember.create({
    data: { operatorId: operator.id, userId: user.id },
  });
  console.log(`created  operator       ${SEEDED_OPERATOR_NAME}`);
}

try {
  await ensureContent();
  await ensureLocations();
  await ensureCategoryConfig();
  await ensurePricingRules();
  await ensureUser(
    required('SEED_ADMIN_EMAIL').toLowerCase(),
    Role.SUPER_ADMIN,
    password('SEED_ADMIN_PASSWORD'),
  );

  // Local accounts for development and tests, one per role, each with the
  // records a registration would have created.
  const developerMachine =
    process.env.ENABLE_DEV_TOOLS === 'true' &&
    (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test');
  if (developerMachine) {
    const local = password('SEED_LOCAL_PASSWORD');
    await ensureUser('customer@flyviman.test', Role.CUSTOMER, local);
    await ensureUser('operator@flyviman.test', Role.OPERATOR_ADMIN, local);
    await ensureUser('ops@flyviman.test', Role.OPS, local);
    await ensureUser('finance@flyviman.test', Role.FINANCE_ADMIN, local);
    await ensureCustomerProfile('customer@flyviman.test');
    await ensureOperator('operator@flyviman.test');
    await ensureUser(
      'suspended@flyviman.test',
      Role.CUSTOMER,
      local,
      UserStatus.SUSPENDED,
    );
  } else if (process.env.SEED_DEMO_ACCOUNTS === 'true') {
    // A proof-of-concept host, where sign-up codes never arrive (D-064):
    // only a customer and an operator administrator, with a long password,
    // and never on a server that can deliver messages for real. Staff roles
    // are not created here; the super administrator approves operators.
    if (process.env.MESSAGING_PROVIDER !== 'sink') {
      throw new Error(
        'SEED_DEMO_ACCOUNTS is only for a proof-of-concept host with MESSAGING_PROVIDER=sink.',
      );
    }
    const demo = required('SEED_LOCAL_PASSWORD');
    if (demo.length < DEMO_PASSWORD_MIN_LENGTH) {
      throw new Error(
        `SEED_LOCAL_PASSWORD must be at least ${DEMO_PASSWORD_MIN_LENGTH} characters on a shared host.`,
      );
    }
    // An existing account keeps its password; delete it to change one.
    await ensureUser('customer@flyviman.test', Role.CUSTOMER, demo);
    await ensureUser('operator@flyviman.test', Role.OPERATOR_ADMIN, demo);
    await ensureCustomerProfile('customer@flyviman.test');
    await ensureOperator('operator@flyviman.test');
  }
} finally {
  await prisma.$disconnect();
}
