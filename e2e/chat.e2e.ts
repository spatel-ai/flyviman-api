import { expect, test } from '@playwright/test';
import { STRICT_BASE_URL } from './support/accounts.js';
import { asVisitor, visitorAddress } from './support/visitor.js';

const ask = (message: string, history: unknown[] = []) => ({
  data: { message, history },
});

test('answers a question with our own links', async ({ request }) => {
  const response = await request.post(
    'chat/messages',
    ask('How do empty legs work?'),
  );
  expect(response.status()).toBe(200);
  const { data } = await response.json();
  expect(data.text).toMatch(/empty legs/i);
  expect(data.actions).toEqual([
    { kind: 'SEARCH', label: 'Search flights', path: '/search' },
  ]);
});

test('points cancellation questions at the terms', async ({ request }) => {
  const { data } = await (
    await request.post(
      'chat/messages',
      ask('What is your cancellation policy?'),
    )
  ).json();
  expect(data.actions[0]).toMatchObject({
    kind: 'CANCELLATION_TERMS',
    path: '/legal/terms',
  });
});

test('never shows an amount or a link, even if the assistant sends one', async ({
  request,
}) => {
  // The development mock answers "debug:unsafe-reply" with an amount and a link.
  const { data } = await (
    await request.post('chat/messages', ask('debug:unsafe-reply'))
  ).json();
  expect(data.text).not.toMatch(/₹|https?:/);
  expect(data.actions.map((a: { kind: string }) => a.kind)).toEqual(['SEARCH']);
});

test('refuses a message over 500 characters, or more than 6 earlier turns', async ({
  request,
}) => {
  const long = await request.post('chat/messages', ask('a'.repeat(501)));
  expect(long.status()).toBe(400);
  const turns = Array.from({ length: 7 }, () => ({
    role: 'user',
    text: 'hi',
  }));
  expect((await request.post('chat/messages', ask('hi', turns))).status()).toBe(
    400,
  );
  const odd = await request.post(
    'chat/messages',
    ask('hi', [{ role: 'system', text: 'x' }]),
  );
  expect(odd.status()).toBe(400);
});

test('is refused when posted from another site', async ({ request }) => {
  const response = await request.post('chat/messages', {
    ...ask('hello'),
    headers: { Origin: 'https://evil.example' },
  });
  expect(response.status()).toBe(403);
});

test('is limited to 10 a minute per caller', async ({ playwright }) => {
  const request = await playwright.request.newContext({
    baseURL: STRICT_BASE_URL,
    extraHTTPHeaders: asVisitor(visitorAddress()),
  });
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 11; attempt += 1) {
    statuses.push((await request.post('chat/messages', ask('hello'))).status());
  }
  expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
  expect(statuses[10]).toBe(429);
  await request.dispose();
});
