import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { ContentService } from '../content/content.service.js';
import { ConsentsService } from './consents.service.js';

/** The service over a content store holding the published policies given. */
function setup(published: string[]) {
  const content = {
    findPolicy: vi.fn((slug: string) =>
      Promise.resolve(published.includes(slug) ? { slug, version: '1' } : null),
    ),
  };
  return new ConsentsService(
    {} as PrismaService,
    content as unknown as ContentService,
  );
}

describe('ConsentsService.assertRegistrationPoliciesPublished', () => {
  it('passes when the terms and the privacy policy are both published', async () => {
    await expect(
      setup(['terms', 'privacy']).assertRegistrationPoliciesPublished(),
    ).resolves.toBeUndefined();
  });

  it.each([[['terms']], [['privacy']], [[]]])(
    'refuses as recording would when only %j is published',
    async (published) => {
      await expect(
        setup(published).assertRegistrationPoliciesPublished(),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ field: 'version', issue: 'is required' }],
      });
    },
  );
});
