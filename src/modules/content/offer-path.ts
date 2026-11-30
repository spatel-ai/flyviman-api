/**
 * First path segments an offer button may point at: public customer pages
 * (flyviman-web `src/app/(customer)`). Account and booking pages are not
 * offer destinations.
 */
const SECTIONS = new Set([
  'search',
  'charter',
  'empty-legs',
  'air-ambulance',
  'aircraft-sales',
  'aviation-solutions',
  'services',
  'about',
  'contact',
  'compare',
  'pilots',
  'legal',
]);

const SAFE_CHARS = /^\/[A-Za-z0-9\-._~/%?=&+,:@]*$/;

/**
 * True for a path on this site: starts with a single `/`, no scheme or host,
 * no `//` or backslash, no dot segments, and a known first segment. `/` alone
 * (the home page) is allowed.
 */
export function isOfferPath(path: string): boolean {
  if (path === '/') return true;
  if (path.length > 200 || !SAFE_CHARS.test(path)) return false;
  if (path.includes('//') || path.includes('..')) return false;
  const first = path.slice(1).split(/[/?]/, 1)[0];
  return SECTIONS.has(first);
}
