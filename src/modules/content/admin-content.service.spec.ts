import { describe, expect, it, vi } from 'vitest';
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
  function offers(promotion: { id: string } | null = null) {
    const tx = {
      promotion: { findUnique: vi.fn().mockResolvedValue(promotion) },
      contentItem: { create: vi.fn() },
    };
    const prisma = {
      $transaction: (run: (t: typeof tx) => unknown) => run(tx),
    } as unknown as PrismaService;
    return new AdminContentService(
      prisma,
      {} as AuditService,
      {} as DocumentsService,
    );
  }

  async function issues(input: Parameters<AdminContentService['create']>[1]) {
    try {
      await offers().create('OFFER', input);
    } catch (error) {
      const e = error as { code: string; details: { field: string }[] };
      return { code: e.code, fields: e.details.map((d) => d.field) };
    }
    return null;
  }

  it('refuses an external or unknown button path', async () => {
    expect(
      await issues({ title: 'a', body: 'b', ctaPath: '//evil.com' }),
    ).toEqual({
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
});
