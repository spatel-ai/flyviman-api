import type { PrismaClient } from './generated/prisma/client.js';
import {
  ContentKind,
  PromotionKind,
  Role,
  ServiceCategory,
} from './generated/prisma/enums.js';

const DAY = 24 * 60 * 60 * 1000;

export interface DemoOffer {
  slug: string;
  title: string;
  body: string;
  artwork: string;
  ctaLabel: string;
  ctaPath: string;
  sortOrder: number;
  promoCode?: string;
}

/** The four demo offers. No text states an amount (business rule 1). */
export const DEMO_OFFERS: DemoOffer[] = [
  {
    slug: 'coast-escapes',
    title: 'Coastal escapes',
    body: 'Goa, Kochi and the Andamans by private jet.',
    artwork: 'coast',
    ctaLabel: 'Plan a getaway',
    ctaPath: '/search',
    sortOrder: 1,
    promoCode: 'COAST10',
  },
  {
    slug: 'himalayan-heli',
    title: 'Himalayan helicopter tours',
    body: 'Kedarnath, Badrinath and the high valleys.',
    artwork: 'mountains',
    ctaLabel: 'Explore helicopters',
    ctaPath: '/search?service=helicopter',
    sortOrder: 2,
  },
  {
    slug: 'empty-legs-week',
    title: 'Empty legs this week',
    body: 'Seats on repositioning flights, often far below a full charter.',
    artwork: 'empty-leg',
    ctaLabel: 'See empty legs',
    ctaPath: '/empty-legs',
    sortOrder: 3,
  },
  {
    slug: 'city-hop',
    title: 'Weekend city hops',
    body: 'Mumbai, Delhi, Bengaluru: fly out Friday, home by Sunday.',
    artwork: 'skyline',
    ctaLabel: 'Search flights',
    ctaPath: '/search',
    sortOrder: 4,
  },
];

/** Creates COAST10 (10% off charter, live for a year) when it is missing. */
async function ensureCoastPromotion(prisma: PrismaClient, adminId: string) {
  const existing = await prisma.promotion.findUnique({
    where: { code: 'COAST10' },
  });
  if (existing) return existing;
  return prisma.promotion.create({
    data: {
      code: 'COAST10',
      name: 'Coastal escapes 10% off',
      kind: PromotionKind.PERCENT,
      percentBasisPoints: 1000,
      category: ServiceCategory.PRIVATE_CHARTER,
      startsAt: new Date(Date.now() - DAY),
      endsAt: new Date(Date.now() + 365 * DAY),
      createdById: adminId,
    },
  });
}

/**
 * Makes the four demo offers exist and be published, found by kind and slug.
 * A rerun updates the copy in place, never adds a second row, keeps a window
 * already set and never touches an uploaded picture. Written as the super
 * administrator, with an audit record for each change.
 */
export async function ensureDemoOffers(
  prisma: PrismaClient,
  adminId: string,
): Promise<number> {
  const admin = await prisma.user.findUniqueOrThrow({
    where: { id: adminId },
  });
  if (admin.role !== Role.SUPER_ADMIN) {
    throw new Error('Demo offers are created by a super administrator.');
  }
  const coast = await ensureCoastPromotion(prisma, adminId);
  for (const offer of DEMO_OFFERS) {
    const key = { kind: ContentKind.OFFER, slug: offer.slug };
    const before = await prisma.contentItem.findUnique({
      where: { kind_slug: key },
    });
    const copy = {
      title: offer.title,
      body: offer.body,
      artwork: offer.artwork,
      ctaLabel: offer.ctaLabel,
      ctaPath: offer.ctaPath,
      sortOrder: offer.sortOrder,
      promotionId: offer.promoCode ? coast.id : null,
    };
    const item = await prisma.contentItem.upsert({
      where: { kind_slug: key },
      create: {
        ...key,
        ...copy,
        publishedAt: new Date(),
        startsAt: new Date(Date.now() - DAY),
        endsAt: new Date(Date.now() + 365 * DAY),
      },
      update: {
        ...copy,
        publishedAt: before?.publishedAt ?? new Date(),
        startsAt: before?.startsAt ?? new Date(Date.now() - DAY),
        endsAt: before?.endsAt ?? new Date(Date.now() + 365 * DAY),
      },
    });
    const changed =
      !before ||
      (Object.keys(copy) as (keyof typeof copy)[]).some(
        (field) => before[field] !== copy[field],
      );
    if (changed) {
      await prisma.auditLog.create({
        data: {
          actorId: adminId,
          actorRole: Role.SUPER_ADMIN,
          action: `content.offer.${before ? 'update' : 'create'}`,
          entityType: 'ContentItem',
          entityId: item.id,
          reason: 'Demo offers seed',
          after: {
            ...copy,
            slug: offer.slug,
            promoCode: offer.promoCode ?? null,
          },
        },
      });
    }
  }
  return DEMO_OFFERS.length;
}
