import { describe, expect, it, vi } from 'vitest';
import { requestContext } from '../../common/context/request-context.js';
import type { Role } from '../../generated/prisma/enums.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { AuditService } from '../audit/audit.service.js';
import type { DocumentsService } from '../documents/documents.service.js';
import { AdminContentService } from './admin-content.service.js';

// Validation runs before the database is touched.
const service = new AdminContentService(
  {} as PrismaService,
  {} as AuditService,
  {} as DocumentsService,
);

const WELCOME = 'customer.welcome';

async function refusal(
  body: string,
  subject: string | null = 'Welcome',
  key = WELCOME,
) {
  try {
    await service.updateTemplate(key, 'EMAIL', {
      subject,
      body,
      isActive: true,
      baseVersion: 0,
    });
  } catch (error) {
    return error as {
      code: string;
      status: number;
      details: { issue: string }[];
    };
  }
  throw new Error('expected a refusal');
}

describe('updateTemplate validation', () => {
  it('refuses a body that drops a required placeholder', async () => {
    const error = await refusal('Hello there.');
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details[0].issue).toContain('{{firstName}}');
  });

  it('refuses a placeholder the template does not supply', async () => {
    const error = await refusal('Hello {{firstName}} {{surname}}');
    expect(error.details[0].issue).toContain('{{surname}}');
  });

  it('requires a subject where the built-in wording has one', async () => {
    const error = await refusal('Hello {{firstName}}', null);
    expect(error.details[0]).toMatchObject({ issue: 'A subject is required.' });
  });

  it('answers 404 for a template that does not exist', async () => {
    const error = await refusal('x', null, 'no.such_key');
    expect(error.code).toBe('NOT_FOUND');
  });
});

describe('updateTemplate version check', () => {
  function withStored(version: number | null) {
    const tx = {
      $executeRaw: vi.fn(),
      notificationTemplate: {
        findUnique: vi
          .fn()
          .mockResolvedValue(
            version === null
              ? null
              : { subject: 'Welcome', body: 'x', isActive: true, version },
          ),
        upsert: vi.fn(),
      },
    };
    const prisma = {
      $transaction: (run: (t: typeof tx) => unknown) => run(tx),
    } as unknown as PrismaService;
    return {
      tx,
      service: new AdminContentService(
        prisma,
        {} as AuditService,
        {} as DocumentsService,
      ),
    };
  }

  const change = (baseVersion: number) => ({
    subject: 'Welcome',
    body: 'Hello {{firstName}}',
    isActive: true,
    baseVersion,
  });

  it.each([
    [3, 2],
    [null, 1],
    [1, 0],
  ])(
    'stored version %s, change made on %s: 409 CONTENT_VERSION_CONFLICT, nothing written',
    async (stored, base) => {
      const { tx, service } = withStored(stored);
      await expect(
        service.updateTemplate(WELCOME, 'EMAIL', change(base)),
      ).rejects.toMatchObject({
        code: 'CONTENT_VERSION_CONFLICT',
        status: 409,
      });
      expect(tx.notificationTemplate.upsert).not.toHaveBeenCalled();
    },
  );
});

describe('offer fields', () => {
  const DAY = 86_400_000;
  const LIVE = {
    id: 'promo-live',
    endedAt: null,
    startsAt: new Date(Date.now() - DAY),
    endsAt: new Date(Date.now() + DAY),
  };

  function offers(promotion: object | null = null) {
    const tx = {
      promotion: { findUnique: vi.fn().mockResolvedValue(promotion) },
      contentItem: { create: vi.fn() },
    };
    const prisma = {
      $transaction: (run: (t: typeof tx) => unknown) => run(tx),
    } as unknown as PrismaService;
    return {
      tx,
      service: new AdminContentService(
        prisma,
        {} as AuditService,
        {} as DocumentsService,
      ),
    };
  }

  /** Runs as a signed-in caller with `role`, or as nobody. */
  function as<T>(role: Role | null, run: () => Promise<T>): Promise<T> {
    return requestContext.run(
      {
        requestId: 'r',
        ipAddress: null,
        ...(role ? { actor: { id: 'u', role } } : {}),
      },
      run,
    );
  }

  async function issues(
    input: Parameters<AdminContentService['create']>[1],
    promotion: object | null = null,
    role: Role | null = 'SUPER_ADMIN',
  ) {
    try {
      await as(role, () => offers(promotion).service.create('OFFER', input));
    } catch (error) {
      const e = error as {
        code: string;
        status: number;
        details: { field: string; issue: string }[];
      };
      return {
        code: e.code,
        status: e.status,
        fields: e.details.map((d) => d.field),
        texts: e.details.map((d) => d.issue),
      };
    }
    return null;
  }

  it('refuses an external or unknown button path', async () => {
    expect(
      await issues({ title: 'a', body: 'b', ctaPath: '//evil.com' }),
    ).toMatchObject({
      code: 'VALIDATION_ERROR',
      fields: ['ctaPath'],
    });
    expect(
      (await issues({ title: 'a', body: 'b', ctaPath: '/account' }))?.fields,
    ).toEqual(['ctaPath']);
  });

  it('refuses a long body, an unknown code and a backwards window', async () => {
    const result = await issues({
      title: 'a',
      body: 'x'.repeat(201),
      promoCode: 'NOPE',
      startsAt: '2026-12-02T00:00:00Z',
      endsAt: '2026-12-01T00:00:00Z',
    });
    expect(result?.fields.sort()).toEqual(['body', 'endsAt', 'promoCode']);
  });

  it('needs a picture, label and path to publish', async () => {
    const result = await issues({ title: 'a', body: 'b', published: true });
    expect(result?.fields).toEqual(['imageFileId', 'ctaLabel', 'ctaPath']);
  });

  it('refuses an artwork the site does not draw', async () => {
    const result = await issues({ title: 'a', body: 'b', artwork: 'sunset' });
    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      fields: ['artwork'],
    });
  });

  it('publishes with an artwork and no picture', async () => {
    const { tx, service } = offers();
    await as('SUPER_ADMIN', () =>
      service.create('OFFER', {
        title: 'a',
        body: 'b',
        artwork: 'coast',
        ctaLabel: 'Go',
        ctaPath: '/search',
        published: true,
      }),
    ).catch(() => undefined); // the audit stub is empty; validation passed
    expect(tx.contentItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ artwork: 'coast' }),
      }),
    );
  });

  it.each(['OPS', null] as const)(
    'refuses a promotion code from %s with 403, before looking it up',
    async (role) => {
      const { tx, service } = offers(LIVE);
      const refusal = await as(role, () =>
        service.create('OFFER', { title: 'a', body: 'b', promoCode: 'WIN' }),
      ).catch((error: { code: string; status: number }) => error);
      expect(refusal).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(tx.promotion.findUnique).not.toHaveBeenCalled();
    },
  );

  it('gives one answer for an unknown code and one that is not running', async () => {
    const unknown = await issues({ title: 'a', body: 'b', promoCode: 'X' });
    for (const notLive of [
      { ...LIVE, endedAt: new Date() },
      { ...LIVE, startsAt: new Date(Date.now() + DAY) },
      { ...LIVE, endsAt: new Date(Date.now() - 1000) },
    ]) {
      expect(
        await issues({ title: 'a', body: 'b', promoCode: 'X' }, notLive),
      ).toEqual(unknown);
    }
    expect(unknown).toMatchObject({ status: 400, fields: ['promoCode'] });
  });

  it('links a running promotion for a super administrator', async () => {
    const { tx, service } = offers(LIVE);
    await as('SUPER_ADMIN', () =>
      service.create('OFFER', { title: 'a', body: 'b', promoCode: 'win' }),
    ).catch(() => undefined); // the audit stub is empty; the link is what counts
    expect(tx.promotion.findUnique).toHaveBeenCalledWith({
      where: { code: 'WIN' },
    });
    expect(tx.contentItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ promotionId: LIVE.id }),
      }),
    );
  });
});
