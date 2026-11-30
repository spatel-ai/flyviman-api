import { statesAnAmount } from './amount-like.js';

describe('statesAnAmount', () => {
  it.each([
    'From ₹4,50,000',
    'Only $500',
    'Rs 5000 off',
    'two lakh rupees',
    'Fly for 45,000',
    'Save 12000',
    '₹2026',
    '2026 rupees',
    '2026k',
    '2026 thousand',
    'Rs. 2026',
    '250000',
    'Rs 2.5 lakh',
    '2,50,000',
    'fifty thousand rupees',
    '5 lakh',
    '1899',
    '2100 off',
  ])('flags %s', (text) => expect(statesAnAmount(text)).toBe(true));

  it.each([
    '10% off',
    'Winter offer: 15% off charters',
    'Book a helicopter tour',
    'Free upgrade on 2 seats',
    'Winter 2026',
    'Holi 2027 getaways',
    'Book by 2026-12-31',
  ])('lets %s through', (text) => expect(statesAnAmount(text)).toBe(false));
});
