import type { Readable } from 'node:stream';
import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception.js';
import { ContentKind, FilePurpose } from '../../generated/prisma/enums.js';
import { StorageProvider } from '../../integrations/storage/storage.provider.js';
import { PrismaService } from '../../prisma/prisma.service.js';

export interface Policy {
  slug: string;
  title: string;
  body: string;
  version: string;
  publishedAt: Date;
}

export interface PublicItem {
  id: string;
  title: string;
  body: string;
}

export interface PublicOffer {
  id: string;
  title: string;
  body: string;
  ctaLabel: string;
  ctaPath: string;
  imageUrl: string | null;
  artwork: string | null;
  promoCode: string | null;
  promoEndsAt: string | null;
  endsAt: string | null;
  order: number;
}

/** Offers the home page can show at once. */
const OFFER_LIMIT = 12;

/** Most items a public list returns, so the answer stays small. */
const PUBLIC_LIMIT = 50;

@Injectable()
export class ContentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageProvider,
  ) {}

  /** A published policy, or `null`. */
  async findPolicy(slug: string): Promise<Policy | null> {
    const item = await this.prisma.contentItem.findUnique({
      where: { kind_slug: { kind: ContentKind.POLICY, slug } },
    });
    if (!item?.publishedAt || item.publishedAt > new Date() || !item.version) {
      return null;
    }
    return {
      slug: item.slug,
      title: item.title,
      body: item.body,
      version: item.version,
      publishedAt: item.publishedAt,
    };
  }

  async getPolicy(slug: string): Promise<Policy> {
    const policy = await this.findPolicy(slug);
    if (!policy) {
      throw new AppException(
        'NOT_FOUND',
        'Policy not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    return policy;
  }

  /** Published banners or questions, in display order, never drafts. */
  async listPublished(kind: 'BANNER' | 'FAQ'): Promise<PublicItem[]> {
    const items = await this.prisma.contentItem.findMany({
      where: { kind, publishedAt: { not: null, lte: new Date() } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
      take: PUBLIC_LIMIT,
      select: { id: true, title: true, body: true },
    });
    return items;
  }

  /**
   * Offers on show now: published, inside their window, with a promotion (if
   * any) still running and the picture present in storage.
   */
  async listOffers(): Promise<PublicOffer[]> {
    const now = new Date();
    const items = await this.prisma.contentItem.findMany({
      where: {
        kind: ContentKind.OFFER,
        publishedAt: { not: null, lte: now },
        // A picture (checked in storage below) or a built-in artwork.
        OR: [
          {
            imageFileId: { not: null },
            imageFile: { is: { uploadedAt: { not: null } } },
          },
          { artwork: { not: null } },
        ],
        ctaLabel: { not: null },
        ctaPath: { not: null },
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          {
            OR: [
              { promotionId: null },
              {
                promotion: {
                  is: {
                    endedAt: null,
                    startsAt: { lte: now },
                    endsAt: { gt: now },
                  },
                },
              },
            ],
          },
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
      take: PUBLIC_LIMIT,
      include: {
        imageFile: { select: { id: true, storageKey: true } },
        promotion: { select: { code: true, endsAt: true } },
      },
    });
    const present = await Promise.all(
      items.map((item) =>
        item.imageFile
          ? this.storage.stat(item.imageFile.storageKey)
          : Promise.resolve(null),
      ),
    );
    return items
      .map((item, index) => ({ item, hasPicture: Boolean(present[index]) }))
      .filter(({ item, hasPicture }) => hasPicture || item.artwork !== null)
      .slice(0, OFFER_LIMIT)
      .map(({ item, hasPicture }) => ({
        id: item.id,
        title: item.title,
        body: item.body,
        ctaLabel: item.ctaLabel ?? '',
        ctaPath: item.ctaPath ?? '/',
        imageUrl: hasPicture
          ? `/api/v1/content/offer-images/${item.imageFileId}`
          : null,
        artwork: item.artwork,
        promoCode: item.promotion?.code ?? null,
        promoEndsAt: item.promotion?.endsAt.toISOString() ?? null,
        endsAt: item.endsAt?.toISOString() ?? null,
        order: item.sortOrder,
      }));
  }

  /**
   * The picture of an offer. Only a marketing image attached to an offer is
   * public; any other file, or one missing from storage, is not found.
   */
  async offerImage(
    fileId: string,
  ): Promise<{ stream: Readable; contentType: string }> {
    const now = new Date();
    const file = await this.prisma.storedFile.findFirst({
      where: {
        id: fileId,
        purpose: FilePurpose.MARKETING_IMAGE,
        uploadedAt: { not: null },
        contentItem: {
          is: {
            kind: ContentKind.OFFER,
            publishedAt: { not: null, lte: now },
            AND: [
              { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
              { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
            ],
          },
        },
      },
      select: { storageKey: true, contentType: true },
    });
    const stream = file ? await this.storage.read(file.storageKey) : null;
    if (!file || !stream) {
      throw new AppException(
        'NOT_FOUND',
        'Image not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    return { stream, contentType: file.contentType };
  }
}
