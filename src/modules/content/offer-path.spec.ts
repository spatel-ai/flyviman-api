import { describe, expect, it } from 'vitest';
import { isOfferPath } from './offer-path.js';

describe('isOfferPath', () => {
  it.each([
    '/',
    '/search',
    '/search?category=CHARTER',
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
  ])('refuses %j', (path) => expect(isOfferPath(path)).toBe(false));
});
