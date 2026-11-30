/** The built-in illustrations an offer can show (drawn by the web app). */
export const OFFER_ARTWORKS = [
  'coast',
  'mountains',
  'empty-leg',
  'skyline',
] as const;

export type OfferArtwork = (typeof OFFER_ARTWORKS)[number];
