import { describe, expect, it } from 'vitest';
import { isOfferPath } from './offer-path.js';

describe('isOfferPath', () => {
  it.each([
    '/',
    '/search',
    '/search?category=CHARTER',
    '/search?q=a%20b',
    '/charter/x',
    '/empty-legs',
  ])('accepts %s', (path) => expect(isOfferPath(path)).toBe(true));

  it.each([
    '',
    'search',
    '//evil.com',
    'https://evil.com',
    '/\\evil.com',
    '/account',
    '/unknown',
    '/search/../account',
    '/javascript:alert(1)',
    '/search\n',
    '/ search',
    '/search/%2e%2e/account',
    '/search/%2E%2E/account',
    '/search%2f%2fevil.com',
    '/search/%2F%2Fevil.com',
    '/search%5cevil.com',
    '/search%5Cevil.com',
  ])('refuses %j', (path) => expect(isOfferPath(path)).toBe(false));
});
