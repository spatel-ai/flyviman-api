import { describe, expect, it } from 'vitest';
import { statesAnAmount } from './common/amount-like.js';
import { OFFER_ARTWORKS } from './modules/content/offer-artwork.js';
import { isOfferPath } from './modules/content/offer-path.js';
import { DEMO_OFFERS } from './seed-offers-core.js';

describe('demo offers', () => {
  it('are four, unique by slug, with a known artwork and path', () => {
    expect(DEMO_OFFERS).toHaveLength(4);
    expect(new Set(DEMO_OFFERS.map((o) => o.slug)).size).toBe(4);
    expect(DEMO_OFFERS.map((o) => o.artwork).sort()).toEqual(
      [...OFFER_ARTWORKS].sort(),
    );
    for (const offer of DEMO_OFFERS) {
      expect(isOfferPath(offer.ctaPath)).toBe(true);
      expect(offer.body.length).toBeLessThanOrEqual(200);
      expect(offer.ctaLabel.length).toBeLessThanOrEqual(40);
    }
  });

  it('state no amount', () => {
    for (const offer of DEMO_OFFERS) {
      expect(statesAnAmount(offer.title)).toBe(false);
      expect(statesAnAmount(offer.body)).toBe(false);
    }
  });
});
