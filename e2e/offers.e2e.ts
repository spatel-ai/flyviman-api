import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { type APIRequestContext, expect, test } from '@playwright/test';

type Playwright = {
  request: {
    newContext(options: { baseURL?: string }): Promise<APIRequestContext>;
  };
};
import { uploadJpeg } from './support/data.js';
import { withPrisma } from './support/db.js';
import { csrfHeaders, signIn } from './support/session.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const DAY = 86_400_000;

async function as(
  playwright: Playwright,
  baseURL: string | undefined,
  account: 'ops' | 'finance' | 'operatorAdmin' | 'superAdmin',
) {
  const context = await playwright.request.newContext({ baseURL });
  await signIn(context, account);
  return context;
}

async function uploadImage(ops: APIRequestContext): Promise<string> {
  const presign = await ops.post('uploads/presign', {
    headers: await csrfHeaders(ops),
    data: {
      purpose: 'MARKETING_IMAGE',
      fileName: 'offer.jpg',
      contentType: 'image/jpeg',
      sizeBytes: JPEG.length,
    },
  });
  expect(presign.status()).toBe(201);
  const { fileId, upload } = (await presign.json()).data;
  const put = await ops.fetch(upload.url, {
    method: upload.method,
    headers: upload.headers,
    data: JPEG,
  });
  expect(put.status()).toBe(200);
  return fileId;
}

async function createOffer(
  ops: APIRequestContext,
  extra: Record<string, unknown> = {},
) {
  const imageFileId = await uploadImage(ops);
  const response = await ops.post('admin/content/offers', {
    headers: await csrfHeaders(ops),
    data: {
      // Letters only: a run of digits reads as an amount and is refused.
      title: `Offer ${randomUUID()
        .slice(0, 8)
        .replace(/\d/g, (d) => 'abcdefghij'[Number(d)])}`,
      body: 'Fly the winter routes.',
      ctaLabel: 'Search charters',
      ctaPath: '/search?category=CHARTER',
      imageFileId,
      published: true,
      ...extra,
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return { ...(await response.json()).data, imageFileId } as {
    id: string;
    imageFileId: string;
    title: string;
  };
}

async function shown(request: APIRequestContext): Promise<string[]> {
  const response = await request.get('content/offers');
  expect(response.status()).toBe(200);
  return ((await response.json()).data as { id: string }[]).map((o) => o.id);
}

async function removeOffer(ops: APIRequestContext, id: string) {
  await ops.delete(`admin/content/offers/${id}`, {
    headers: await csrfHeaders(ops),
  });
}

async function makePromotion(endedAt: Date | null) {
  const code = `OFR${randomUUID().replace(/-/g, '').slice(0, 8)}`.toUpperCase();
  await withPrisma((prisma) =>
    prisma.promotion.create({
      data: {
        code,
        name: 'Offer promo',
        kind: 'PERCENT',
        percentBasisPoints: 500,
        startsAt: new Date(Date.now() - DAY),
        endsAt: new Date(Date.now() + 30 * DAY),
        endedAt,
      },
    }),
  );
  return code;
}

test.describe('offers', () => {
  test('an offer cannot state a price, but a percentage is fine', async ({
    playwright,
    baseURL,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const refused = await ops.post('admin/content/offers', {
      headers: await csrfHeaders(ops),
      data: { title: 'Charters from ₹4,50,000', body: 'Fly.' },
    });
    expect(refused.status()).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain(
      'Offers cannot state a price; link to search instead',
    );
    const ok = await createOffer(ops, { title: 'Winter: 10% off charters' });
    await removeOffer(ops, ok.id);
  });

  test('an offer title with a year is not an amount', async ({
    playwright,
    baseURL,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const ok = await createOffer(ops, { title: 'Winter 2026' });
    expect(ok.title).toBe('Winter 2026');
    await removeOffer(ops, ok.id);
  });

  test('operations see no promotion code in the admin offer list', async ({
    playwright,
    baseURL,
  }) => {
    const admin = await as(playwright, baseURL, 'superAdmin');
    const code = await makePromotion(null);
    const offer = await createOffer(admin, { promoCode: code });
    try {
      const ops = await as(playwright, baseURL, 'ops');
      const row = async (who: APIRequestContext) =>
        (
          (await (await who.get('admin/content/offers')).json()).data as {
            id: string;
            promoCode: string | null;
          }[]
        ).find((o) => o.id === offer.id);
      expect((await row(ops))?.promoCode).toBeNull();
      expect((await row(admin))?.promoCode).toBe(code);
    } finally {
      await removeOffer(admin, offer.id);
    }
  });

  test('a live offer is listed with its picture; the picture route sends cache headers', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'superAdmin');
    const code = await makePromotion(null);
    const offer = await createOffer(ops, { promoCode: code.toLowerCase() });
    try {
      const response = await request.get('content/offers');
      expect(response.headers()['cache-control']).toContain('public');
      const item = (await response.json()).data.find(
        (o: { id: string }) => o.id === offer.id,
      );
      expect(Object.keys(item).sort()).toEqual([
        'artwork',
        'body',
        'ctaLabel',
        'ctaPath',
        'endsAt',
        'id',
        'imageUrl',
        'order',
        'promoCode',
        'promoEndsAt',
        'title',
      ]);
      expect(item.artwork).toBeNull();
      expect(item.promoCode).toBe(code);
      expect(item.promoEndsAt).not.toBeNull();
      expect(item.imageUrl).toBe(
        `/api/v1/content/offer-images/${offer.imageFileId}`,
      );

      const image = await request.get(
        `content/offer-images/${offer.imageFileId}`,
      );
      expect(image.status()).toBe(200);
      expect(image.headers()['content-type']).toContain('image/jpeg');
      expect(image.headers()['cache-control']).toBe(
        'public, max-age=86400, immutable',
      );
      expect(image.headers()['x-content-type-options']).toBe('nosniff');
      expect(image.headers()['cross-origin-resource-policy']).toBe(
        'cross-origin',
      );
      expect(Buffer.from(await image.body())).toEqual(JPEG);
    } finally {
      await removeOffer(ops, offer.id);
    }
  });

  test('the schedule window and the draft state decide what shows', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const future = await createOffer(ops, {
      startsAt: new Date(Date.now() + DAY).toISOString(),
    });
    const past = await createOffer(ops, {
      startsAt: new Date(Date.now() - 3 * DAY).toISOString(),
      endsAt: new Date(Date.now() - DAY).toISOString(),
    });
    const draft = await createOffer(ops, { published: false });
    const open = await createOffer(ops, {
      startsAt: new Date(Date.now() - DAY).toISOString(),
      endsAt: new Date(Date.now() + DAY).toISOString(),
    });
    try {
      const ids = await shown(request);
      expect(ids).toContain(open.id);
      for (const hidden of [future, past, draft]) {
        expect(ids).not.toContain(hidden.id);
        // Its picture is not public either.
        const image = await request.get(
          `content/offer-images/${hidden.imageFileId}`,
        );
        expect(image.status()).toBe(404);
      }
    } finally {
      for (const o of [future, past, draft, open]) await removeOffer(ops, o.id);
    }
  });

  test('an offer hides once its promotion ends', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const admin = await as(playwright, baseURL, 'superAdmin');
    const code = await makePromotion(null);
    const offer = await createOffer(admin, { promoCode: code });
    try {
      expect(await shown(request)).toContain(offer.id);
      await withPrisma((prisma) =>
        prisma.promotion.update({
          where: { code },
          data: { endedAt: new Date() },
        }),
      );
      expect(await shown(request)).not.toContain(offer.id);
      // The link already held survives other edits.
      const edited = await admin.patch(`admin/content/offers/${offer.id}`, {
        headers: await csrfHeaders(admin),
        data: { title: 'Edited', promoCode: code },
      });
      expect(edited.status(), await edited.text()).toBe(200);
    } finally {
      await removeOffer(admin, offer.id);
    }
  });

  test('only a super administrator links a promotion, and only a running one', async ({
    playwright,
    baseURL,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const admin = await as(playwright, baseURL, 'superAdmin');
    const live = await makePromotion(null);
    const ended = await makePromotion(new Date());
    const headers = await csrfHeaders(admin);

    // Operations cannot link, change or clear a code, nor learn which exist.
    for (const promoCode of [live, 'NOSUCHCODE']) {
      const refused = await ops.post('admin/content/offers', {
        headers: await csrfHeaders(ops),
        data: { title: 'x', body: 'y', promoCode },
      });
      expect(refused.status()).toBe(403);
      expect((await refused.json()).error.code).toBe('FORBIDDEN');
    }

    // Unknown and not running read the same.
    const answers: unknown[] = [];
    for (const promoCode of ['NOSUCHCODE', ended]) {
      const response = await admin.post('admin/content/offers', {
        headers,
        data: { title: 'x', body: 'y', promoCode },
      });
      expect(response.status()).toBe(400);
      const { error } = await response.json();
      answers.push({ code: error.code, details: error.details });
    }
    expect(answers[1]).toEqual(answers[0]);

    const offer = await createOffer(admin, { promoCode: live });
    try {
      const create = await withPrisma((prisma) =>
        prisma.auditLog.findFirstOrThrow({
          where: { entityId: offer.id, action: 'content.offer.create' },
        }),
      );
      expect(create.after).toMatchObject({ promoCode: live });

      const opsHeaders = await csrfHeaders(ops);
      const clear = await ops.patch(`admin/content/offers/${offer.id}`, {
        headers: opsHeaders,
        data: { promoCode: null },
      });
      expect(clear.status()).toBe(403);
      // Other fields stay theirs to edit.
      const retitled = await ops.patch(`admin/content/offers/${offer.id}`, {
        headers: opsHeaders,
        data: { title: 'Retitled' },
      });
      expect(retitled.status()).toBe(200);
      // Operations never see the code, but the link is kept.
      expect((await retitled.json()).data.promoCode).toBeNull();
      const kept = await withPrisma((prisma) =>
        prisma.contentItem.findUniqueOrThrow({
          where: { id: offer.id },
          include: { promotion: { select: { code: true } } },
        }),
      );
      expect(kept.promotion?.code).toBe(live);

      const unlinked = await admin.patch(`admin/content/offers/${offer.id}`, {
        headers,
        data: { promoCode: null },
      });
      expect(unlinked.status()).toBe(200);
      const update = await withPrisma((prisma) =>
        prisma.auditLog.findFirstOrThrow({
          where: { entityId: offer.id, action: 'content.offer.update' },
          orderBy: { createdAt: 'desc' },
        }),
      );
      expect(update.before).toMatchObject({ promoCode: live });
      expect(update.after).toMatchObject({ promoCode: null });
    } finally {
      await removeOffer(admin, offer.id);
    }
  });

  test('an offer whose picture is missing from storage is hidden', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const offer = await createOffer(ops);
    try {
      expect(await shown(request)).toContain(offer.id);
      const key = await withPrisma(
        async (prisma) =>
          (
            await prisma.storedFile.findUniqueOrThrow({
              where: { id: offer.imageFileId },
            })
          ).storageKey,
      );
      rmSync(resolve('.storage', key));
      expect(await shown(request)).not.toContain(offer.id);
      const image = await request.get(
        `content/offer-images/${offer.imageFileId}`,
      );
      expect(image.status()).toBe(404);
    } finally {
      await removeOffer(ops, offer.id);
    }
  });

  test('an offer with an artwork only is listed without a picture; invalid artwork is refused', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const headers = await csrfHeaders(ops);
    const base = {
      title: 'Coast offer test',
      body: 'Goa by private jet.',
      ctaLabel: 'Plan a getaway',
      ctaPath: '/search',
    };
    const bad = await ops.post('admin/content/offers', {
      headers,
      data: { ...base, artwork: 'sunset' },
    });
    expect(bad.status()).toBe(400);
    // Published with neither a picture nor an artwork: refused.
    const none = await ops.post('admin/content/offers', {
      headers,
      data: { ...base, published: true },
    });
    expect(none.status()).toBe(400);

    const created = await ops.post('admin/content/offers', {
      headers,
      data: { ...base, artwork: 'coast', published: true },
    });
    expect(created.status(), await created.text()).toBe(201);
    const offer = (await created.json()).data;
    expect(offer.artwork).toBe('coast');
    expect(offer.imageFileId).toBeNull();
    try {
      const item = (
        (await (await request.get('content/offers')).json()).data as {
          id: string;
          artwork: string | null;
          imageUrl: string | null;
        }[]
      ).find((o) => o.id === offer.id);
      expect(item).toMatchObject({ artwork: 'coast', imageUrl: null });

      // Clearing the artwork of a published offer with no picture is refused.
      const clear = await ops.patch(`admin/content/offers/${offer.id}`, {
        headers,
        data: { artwork: null },
      });
      expect(clear.status()).toBe(400);
      const invalid = await ops.patch(`admin/content/offers/${offer.id}`, {
        headers,
        data: { artwork: 'mountains' },
      });
      expect(invalid.status()).toBe(200);
      expect((await invalid.json()).data.artwork).toBe('mountains');
    } finally {
      await removeOffer(ops, offer.id);
    }
  });

  test('an offer whose picture file is missing falls back to its artwork', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const offer = await createOffer(ops, { artwork: 'skyline' });
    try {
      const key = await withPrisma(
        async (prisma) =>
          (
            await prisma.storedFile.findUniqueOrThrow({
              where: { id: offer.imageFileId },
            })
          ).storageKey,
      );
      rmSync(resolve('.storage', key));
      const item = (
        (await (await request.get('content/offers')).json()).data as {
          id: string;
          artwork: string | null;
          imageUrl: string | null;
        }[]
      ).find((o) => o.id === offer.id);
      expect(item).toMatchObject({ artwork: 'skyline', imageUrl: null });
    } finally {
      await removeOffer(ops, offer.id);
    }
  });

  test('the picture route serves nothing but offer pictures', async ({
    playwright,
    baseURL,
    request,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const unattached = await uploadImage(ops);
    expect(
      (await request.get(`content/offer-images/${unattached}`)).status(),
    ).toBe(404);
    expect(
      (await request.get(`content/offer-images/${randomUUID()}`)).status(),
    ).toBe(404);
    expect(
      (await request.get('content/offer-images/not-a-uuid')).status(),
    ).toBe(400);

    const operator = await as(playwright, baseURL, 'operatorAdmin');
    const photo = await uploadJpeg(operator, await csrfHeaders(operator));
    expect((await request.get(`content/offer-images/${photo}`)).status()).toBe(
      404,
    );
  });

  test('operations validate, replace the picture and delete; finance cannot', async ({
    playwright,
    baseURL,
  }) => {
    const ops = await as(playwright, baseURL, 'ops');
    const headers = await csrfHeaders(ops);

    for (const [data, field] of [
      [{ title: 'x', body: 'y', ctaPath: '//evil.com' }, 'ctaPath'],
      [{ title: 'x', body: 'y', ctaPath: 'https://evil.com' }, 'ctaPath'],
      [{ title: 'x', body: 'y', published: true }, 'imageFileId'],
      [
        {
          title: 'x',
          body: 'y',
          startsAt: '2026-12-02T00:00:00Z',
          endsAt: '2026-12-01T00:00:00Z',
        },
        'endsAt',
      ],
    ] as const) {
      const response = await ops.post('admin/content/offers', {
        headers,
        data,
      });
      expect(response.status()).toBe(400);
      expect(JSON.stringify(await response.json())).toContain(field);
    }
    const stray = await ops.post('admin/content/offers', {
      headers,
      data: { title: 'x', body: 'y', unknownField: 1 },
    });
    expect(stray.status()).toBe(400);

    const pdf = await ops.post('uploads/presign', {
      headers,
      data: {
        purpose: 'MARKETING_IMAGE',
        fileName: 'a.pdf',
        contentType: 'application/pdf',
        sizeBytes: 10,
      },
    });
    expect(pdf.status()).toBe(400);

    const offer = await createOffer(ops);
    const second = await uploadImage(ops);
    const changed = await ops.patch(`admin/content/offers/${offer.id}`, {
      headers,
      data: { imageFileId: second, title: 'Changed' },
    });
    expect(changed.status()).toBe(200);
    // The replaced picture is released and deleted.
    const gone = await withPrisma((prisma) =>
      prisma.storedFile.count({ where: { id: offer.imageFileId } }),
    );
    expect(gone).toBe(0);

    const audit = await withPrisma((prisma) =>
      prisma.auditLog.findMany({
        where: { entityType: 'ContentItem', entityId: offer.id },
      }),
    );
    expect(audit.map((row) => row.action)).toEqual(
      expect.arrayContaining(['content.offer.create', 'content.offer.update']),
    );

    // A picture already attached to an offer cannot be attached again.
    const reuse = await ops.post('admin/content/offers', {
      headers,
      data: { title: 'x', body: 'y', imageFileId: second },
    });
    expect(reuse.status()).toBe(422);

    const finance = await as(playwright, baseURL, 'finance');
    const fHeaders = await csrfHeaders(finance);
    expect((await finance.get('admin/content/offers')).status()).toBe(403);
    expect(
      (
        await finance.post('admin/content/offers', {
          headers: fHeaders,
          data: { title: 'x', body: 'y' },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await finance.post('uploads/presign', {
          headers: fHeaders,
          data: {
            purpose: 'MARKETING_IMAGE',
            fileName: 'a.jpg',
            contentType: 'image/jpeg',
            sizeBytes: 4,
          },
        })
      ).status(),
    ).toBe(403);

    const removed = await ops.delete(`admin/content/offers/${offer.id}`, {
      headers,
    });
    expect(removed.status()).toBe(204);
    expect(
      await withPrisma((prisma) =>
        prisma.storedFile.count({ where: { id: second } }),
      ),
    ).toBe(0);
  });
});
