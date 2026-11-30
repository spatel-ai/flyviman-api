import { randomBytes } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { statesAnAmount } from '../../common/amount-like.js';
import { requestContext } from '../../common/context/request-context.js';
import { AppException } from '../../common/errors/app.exception.js';
import type { ContentItem, Prisma } from '../../generated/prisma/client.js';
import {
  ContentKind,
  FilePurpose,
  type NotificationChannel,
  Role,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import {
  DEFAULT_TEMPLATES,
  placeholdersOf,
} from '../notifications/templates.js';
import { OFFER_ARTWORKS } from './offer-artwork.js';
import { isOfferPath } from './offer-path.js';

export type ManagedKind = 'BANNER' | 'FAQ' | 'OFFER';

export interface ItemInput {
  title?: string;
  body?: string;
  region?: string | null;
  sortOrder?: number;
  published?: boolean;
  // Offers only.
  imageFileId?: string | null;
  artwork?: string | null;
  ctaLabel?: string | null;
  ctaPath?: string | null;
  promoCode?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
}

/** An offer is one line under its title. */
const OFFER_BODY_MAX = 200;

function notFound(what: string): AppException {
  return new AppException(
    'NOT_FOUND',
    `${what} not found.`,
    HttpStatus.NOT_FOUND,
  );
}

function slugFrom(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'item'}-${randomBytes(3).toString('hex')}`;
}

/** What an audit record keeps of a banner or question: public copy only. */
function snapshot(item: ContentItemWithCode) {
  return {
    slug: item.slug,
    title: item.title,
    body: item.body,
    region: item.region,
    sortOrder: item.sortOrder,
    published: item.publishedAt !== null,
    imageFileId: item.imageFileId,
    artwork: item.artwork,
    ctaLabel: item.ctaLabel,
    ctaPath: item.ctaPath,
    promotionId: item.promotionId,
    promoCode: item.promotion?.code ?? null,
    startsAt: item.startsAt?.toISOString() ?? null,
    endsAt: item.endsAt?.toISOString() ?? null,
  };
}

type ContentItemWithCode = ContentItem & {
  promotion?: { code: string } | null;
};

const isoDay = () => new Date().toISOString().slice(0, 10);

/** Started, not ended early and not past its end (as `listOffers` shows). */
function isRunning(promotion: {
  endedAt: Date | null;
  startsAt: Date;
  endsAt: Date;
}): boolean {
  const now = new Date();
  return (
    promotion.endedAt === null &&
    promotion.startsAt <= now &&
    promotion.endsAt > now
  );
}

@Injectable()
export class AdminContentService {
  private readonly logger = new Logger(AdminContentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly documents: DocumentsService,
  ) {}

  // Banners and questions -------------------------------------------------

  /** Every item with the code of the promotion it advertises, if any. */
  async list(kind: ManagedKind): Promise<ContentItemWithCode[]> {
    const items = await this.prisma.contentItem.findMany({
      where: { kind },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      include: { promotion: { select: { code: true } } },
    });
    return items;
  }

  /**
   * Checks and resolves the offer-only fields of a create or update against
   * what the item holds now. Claims a newly uploaded picture in the same
   * transaction. Throws 400 listing every problem.
   */
  private async offerData(
    tx: Prisma.TransactionClient,
    input: ItemInput,
    before: ContentItem | null,
    published: boolean,
  ): Promise<Prisma.ContentItemUncheckedUpdateInput> {
    const issues: { field: string; issue: string }[] = [];
    const data: Prisma.ContentItemUncheckedUpdateInput = {};

    if (input.body !== undefined && input.body.length > OFFER_BODY_MAX) {
      issues.push({
        field: 'body',
        issue: `An offer is one line, up to ${OFFER_BODY_MAX} characters.`,
      });
    }
    for (const field of ['title', 'body'] as const) {
      const text = input[field];
      if (text !== undefined && statesAnAmount(text)) {
        issues.push({
          field,
          issue: 'Offers cannot state a price; link to search instead',
        });
      }
    }
    if (input.artwork !== undefined) {
      if (
        input.artwork !== null &&
        !(OFFER_ARTWORKS as readonly string[]).includes(input.artwork)
      ) {
        issues.push({
          field: 'artwork',
          issue: `Use one of: ${OFFER_ARTWORKS.join(', ')}.`,
        });
      }
      data.artwork = input.artwork;
    }
    if (input.ctaLabel !== undefined) data.ctaLabel = input.ctaLabel;
    if (input.ctaPath !== undefined) {
      if (input.ctaPath !== null && !isOfferPath(input.ctaPath)) {
        issues.push({
          field: 'ctaPath',
          issue:
            'Use a page on this site, for example /search or /charter (no other sites).',
        });
      }
      data.ctaPath = input.ctaPath;
    }
    if (input.startsAt !== undefined) {
      data.startsAt = input.startsAt ? new Date(input.startsAt) : null;
    }
    if (input.endsAt !== undefined) {
      data.endsAt = input.endsAt ? new Date(input.endsAt) : null;
    }
    if (input.promoCode !== undefined) {
      const code = input.promoCode?.trim().toUpperCase();
      // Only a super administrator links a promotion: operations cannot see
      // promotions, so they may neither probe codes nor publish one.
      if (requestContext.get()?.actor?.role !== Role.SUPER_ADMIN) {
        if (code || before?.promotionId) {
          throw new AppException(
            'FORBIDDEN',
            'Only a super administrator can link a promotion code.',
            HttpStatus.FORBIDDEN,
            [{ field: 'promoCode', issue: 'super administrator only' }],
          );
        }
      } else if (!code) {
        data.promotionId = null;
      } else {
        const promotion = await tx.promotion.findUnique({ where: { code } });
        // Unknown and not running read the same. The link already held may
        // stay when its promotion has since ended.
        if (
          promotion &&
          (promotion.id === before?.promotionId || isRunning(promotion))
        ) {
          data.promotionId = promotion.id;
        } else {
          issues.push({
            field: 'promoCode',
            issue: 'No promotion with this code is running now.',
          });
        }
      }
    }
    if (input.imageFileId !== undefined) {
      if (input.imageFileId === null) {
        data.imageFileId = null;
      } else if (input.imageFileId !== before?.imageFileId) {
        const actor = requestContext.get()?.actor?.id;
        const file = await this.documents.claim(
          input.imageFileId,
          actor ?? '',
          FilePurpose.MARKETING_IMAGE,
          tx,
        );
        data.imageFileId = file.id;
      }
    }

    const finalValue = <T>(key: keyof typeof data, current: T | null) =>
      (data[key] === undefined ? current : data[key]) as T | null;
    const startsAt = finalValue(
      'startsAt',
      before?.startsAt ?? null,
    ) as Date | null;
    const endsAt = finalValue('endsAt', before?.endsAt ?? null) as Date | null;
    if (startsAt && endsAt && endsAt <= startsAt) {
      issues.push({ field: 'endsAt', issue: 'Must be after the start.' });
    }
    if (published) {
      // A picture or a built-in artwork; either one lets it publish.
      if (
        !finalValue('imageFileId', before?.imageFileId ?? null) &&
        !finalValue('artwork', before?.artwork ?? null)
      ) {
        issues.push({
          field: 'imageFileId',
          issue: 'A picture or an artwork is required to publish an offer.',
        });
      }
      for (const [field, current] of [
        ['ctaLabel', before?.ctaLabel],
        ['ctaPath', before?.ctaPath],
      ] as const) {
        if (!finalValue(field, current ?? null)) {
          issues.push({
            field,
            issue: 'Required to publish an offer.',
          });
        }
      }
    }
    if (issues.length > 0) {
      throw new AppException(
        'VALIDATION_ERROR',
        'The request is not valid.',
        HttpStatus.BAD_REQUEST,
        issues,
      );
    }
    return data;
  }

  /** Deletes a replaced or removed picture once the change has committed. */
  private async dropImage(fileId: string | null | undefined): Promise<void> {
    if (!fileId) return;
    try {
      await this.documents.remove(fileId);
    } catch {
      this.logger.warn('Could not delete an unused offer image.');
    }
  }

  /** A picture can belong to one offer only: a lost race is a 409, not a 500. */
  private async guardImageUnique<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        throw new AppException(
          'CONFLICT',
          'This picture is already used by another offer. Upload it again.',
          HttpStatus.CONFLICT,
          [{ field: 'imageFileId', issue: 'already used by another offer' }],
        );
      }
      throw error;
    }
  }

  async create(
    kind: ManagedKind,
    input: ItemInput,
  ): Promise<ContentItemWithCode> {
    return this.guardImageUnique(() => this.createItem(kind, input));
  }

  private createItem(
    kind: ManagedKind,
    input: ItemInput,
  ): Promise<ContentItemWithCode> {
    return this.prisma.$transaction(async (tx) => {
      const extra =
        kind === 'OFFER'
          ? await this.offerData(tx, input, null, input.published === true)
          : {};
      const item = await tx.contentItem.create({
        include: { promotion: { select: { code: true } } },
        data: {
          ...(extra as Prisma.ContentItemUncheckedCreateInput),
          kind,
          slug: slugFrom(input.title ?? ''),
          title: input.title ?? '',
          body: input.body ?? '',
          region: input.region?.trim().toUpperCase() || null,
          sortOrder: input.sortOrder ?? 0,
          publishedAt: input.published ? new Date() : null,
        },
      });
      await this.audit.record(
        {
          action: `content.${kind.toLowerCase()}.create`,
          entityType: 'ContentItem',
          entityId: item.id,
          after: snapshot(item),
        },
        tx,
      );
      return item;
    });
  }

  async update(
    kind: ManagedKind,
    id: string,
    input: ItemInput,
  ): Promise<ContentItemWithCode> {
    const { item, before } = await this.guardImageUnique(() =>
      this.prisma.$transaction(async (tx) => {
        const before = await tx.contentItem.findFirst({
          where: { id, kind },
          include: { promotion: { select: { code: true } } },
        });
        if (!before) throw notFound('Entry');
        let publishedAt = before.publishedAt;
        if (input.published === true && !publishedAt) publishedAt = new Date();
        if (input.published === false) publishedAt = null;
        const extra =
          kind === 'OFFER'
            ? await this.offerData(tx, input, before, publishedAt !== null)
            : {};
        const item = await tx.contentItem.update({
          where: { id },
          include: { promotion: { select: { code: true } } },
          data: {
            ...extra,
            title: input.title,
            body: input.body,
            region:
              input.region === undefined
                ? undefined
                : input.region?.trim().toUpperCase() || null,
            sortOrder: input.sortOrder,
            publishedAt,
          },
        });
        await this.audit.record(
          {
            action: `content.${kind.toLowerCase()}.update`,
            entityType: 'ContentItem',
            entityId: id,
            before: snapshot(before),
            after: snapshot(item),
          },
          tx,
        );
        return { item, before };
      }),
    );
    if (before.imageFileId && before.imageFileId !== item.imageFileId) {
      await this.dropImage(before.imageFileId);
    }
    return item;
  }

  async remove(kind: ManagedKind, id: string): Promise<void> {
    const imageFileId = await this.prisma.$transaction(async (tx) => {
      const before = await tx.contentItem.findFirst({
        where: { id, kind },
        include: { promotion: { select: { code: true } } },
      });
      if (!before) throw notFound('Entry');
      await tx.contentItem.delete({ where: { id } });
      await this.audit.record(
        {
          action: `content.${kind.toLowerCase()}.delete`,
          entityType: 'ContentItem',
          entityId: id,
          before: snapshot(before),
        },
        tx,
      );
      return before.imageFileId;
    });
    await this.dropImage(imageFileId);
  }

  // Policies --------------------------------------------------------------

  async listPolicies() {
    const [items, counts] = await Promise.all([
      this.prisma.contentItem.findMany({
        where: { kind: ContentKind.POLICY },
        orderBy: { slug: 'asc' },
      }),
      this.prisma.policyVersion.groupBy({ by: ['slug'], _count: true }),
    ]);
    const count = new Map(counts.map((row) => [row.slug, row._count]));
    return items.map((item) => ({
      item,
      // A policy seeded before versions were kept counts as one.
      versionCount: Math.max(count.get(item.slug) ?? 0, item.version ? 1 : 0),
    }));
  }

  /**
   * Publishes a new version. The text a customer accepted is never changed:
   * the current text is kept as a `PolicyVersion` first, and the new text
   * gets a new version string. `baseVersion` is the version count
   * the editor loaded: if another version was published since, 409
   * `CONTENT_VERSION_CONFLICT`. Sending the current text again is refused
   * (422 `CONTENT_UNCHANGED`). Both are checked under the per-policy lock, so
   * two publishes at once cannot both pass.
   */
  async publishPolicy(
    slug: string,
    input: { title: string; body: string; baseVersion: number },
  ) {
    return this.prisma.$transaction(async (tx) => {
      // One publisher per policy at a time.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`policy:${slug}`}))`;
      const key = { kind: ContentKind.POLICY, slug };
      const current = await tx.contentItem.findUnique({
        where: { kind_slug: key },
      });
      const versions = await tx.policyVersion.findMany({
        where: { slug },
        select: { version: true },
      });
      const used = new Set(versions.map((row) => row.version));
      // The count the editor saw (`listPolicies`), before anything is written.
      const latest = Math.max(versions.length, current?.version ? 1 : 0);
      if (input.baseVersion !== latest) {
        throw new AppException(
          'CONTENT_VERSION_CONFLICT',
          'Another version of this policy was published after you opened it. Reload it and make your changes again.',
          HttpStatus.CONFLICT,
          [{ field: 'baseVersion', issue: `The latest version is ${latest}.` }],
        );
      }
      if (
        current?.version &&
        current.publishedAt &&
        !used.has(current.version)
      ) {
        await tx.policyVersion.create({
          data: {
            slug,
            version: current.version,
            title: current.title,
            body: current.body,
            publishedAt: current.publishedAt,
          },
        });
        used.add(current.version);
      }
      if (
        current?.publishedAt &&
        current.title === input.title &&
        current.body === input.body
      ) {
        throw new AppException(
          'CONTENT_UNCHANGED',
          'This text is already the published version.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      const text = { title: input.title, body: input.body };

      let version = isoDay();
      for (let n = 2; used.has(version); n += 1) version = `${isoDay()}.${n}`;
      const publishedAt = new Date();
      await tx.policyVersion.create({
        data: {
          slug,
          version,
          title: input.title,
          body: input.body,
          publishedAt,
          publishedBy: requestContext.get()?.actor?.id ?? null,
        },
      });
      const item = await tx.contentItem.upsert({
        where: { kind_slug: key },
        create: { ...key, ...text, version, publishedAt },
        update: { ...text, version, publishedAt },
      });
      await this.audit.record(
        {
          action: 'content.policy.publish',
          entityType: 'Policy',
          entityId: slug,
          before: current
            ? {
                version: current.version,
                title: current.title,
                bodyLength: current.body.length,
              }
            : undefined,
          after: {
            version,
            title: item.title,
            bodyLength: item.body.length,
          },
        },
        tx,
      );
      return { item, versionCount: used.size + 1 };
    });
  }

  // Notification templates ------------------------------------------------

  async listTemplates() {
    const stored = await this.prisma.notificationTemplate.findMany();
    const byKey = new Map(
      stored.map((row) => [`${row.key}|${row.channel}`, row]),
    );
    return DEFAULT_TEMPLATES.map((builtIn) => {
      const row = byKey.get(`${builtIn.key}|${builtIn.channel}`);
      return {
        key: builtIn.key,
        channel: builtIn.channel,
        subject: row ? row.subject : (builtIn.subject ?? null),
        body: row ? row.body : builtIn.body,
        isActive: row ? row.isActive : true,
        placeholders: this.required(builtIn),
        stored: Boolean(row),
        version: row?.version ?? 0,
      };
    });
  }

  private required(builtIn: { subject?: string; body: string }): string[] {
    return [
      ...new Set([
        ...placeholdersOf(builtIn.subject),
        ...placeholdersOf(builtIn.body),
      ]),
    ].sort();
  }

  async updateTemplate(
    key: string,
    channel: NotificationChannel,
    input: {
      subject?: string | null;
      body: string;
      isActive: boolean;
      baseVersion: number;
    },
  ) {
    const builtIn = DEFAULT_TEMPLATES.find(
      (t) => t.key === key && t.channel === channel,
    );
    if (!builtIn) throw notFound('Template');

    const subject = input.subject?.trim() || null;
    const details: { field: string; issue: string }[] = [];
    if (builtIn.subject && !subject) {
      details.push({ field: 'subject', issue: 'A subject is required.' });
    }
    if (!builtIn.subject && subject) {
      details.push({ field: 'subject', issue: 'This channel has no subject.' });
    }
    const required = this.required(builtIn);
    const present = new Set([
      ...placeholdersOf(subject),
      ...placeholdersOf(input.body),
    ]);
    const missing = required.filter((name) => !present.has(name));
    const unknown = [...present].filter((name) => !required.includes(name));
    if (missing.length > 0) {
      details.push({
        field: 'body',
        issue: `Keep the placeholders ${missing.map((n) => `{{${n}}}`).join(', ')}.`,
      });
    }
    if (unknown.length > 0) {
      details.push({
        field: 'body',
        issue: `Unknown placeholders ${unknown.map((n) => `{{${n}}}`).join(', ')}; allowed: ${required.map((n) => `{{${n}}}`).join(', ') || 'none'}.`,
      });
    }
    if (details.length > 0) {
      throw new AppException(
        'VALIDATION_ERROR',
        'The template is not valid.',
        HttpStatus.BAD_REQUEST,
        details,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // One editor per template at a time, so two changes made on the same
      // version cannot both pass the check below.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`template:${key}:${channel}`}))`;
      const where = { key_channel: { key, channel } };
      const before = await tx.notificationTemplate.findUnique({ where });
      const current = before?.version ?? 0;
      if (input.baseVersion !== current) {
        throw new AppException(
          'CONTENT_VERSION_CONFLICT',
          'This template was changed after you opened it. Reload it and make your changes again.',
          HttpStatus.CONFLICT,
          [
            {
              field: 'baseVersion',
              issue: `The latest version is ${current}.`,
            },
          ],
        );
      }
      const row = await tx.notificationTemplate.upsert({
        where,
        create: {
          key,
          channel,
          subject,
          body: input.body,
          isActive: input.isActive,
          version: 1,
        },
        update: {
          subject,
          body: input.body,
          isActive: input.isActive,
          version: current + 1,
        },
      });
      const shape = (t: {
        subject: string | null;
        body: string;
        isActive: boolean;
      }) => ({ subject: t.subject, body: t.body, isActive: t.isActive });
      await this.audit.record(
        {
          action: 'content.notification_template.update',
          entityType: 'NotificationTemplate',
          entityId: `${key}:${channel}`,
          before: shape(
            before ?? {
              subject: builtIn.subject ?? null,
              body: builtIn.body,
              isActive: true,
            },
          ),
          after: shape(row),
        },
        tx,
      );
      return {
        key,
        channel,
        subject: row.subject,
        body: row.body,
        isActive: row.isActive,
        placeholders: required,
        stored: true,
        version: row.version,
      };
    });
  }
}
