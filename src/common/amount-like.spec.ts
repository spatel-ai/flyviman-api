import { statesAnAmount } from './amount-like.js';

describe('statesAnAmount', () => {
  it.each([
    'From ₹4,50,000',
    'Only $500',
    'Rs 5000 off',
    'two lakh rupees',
    'Fly for 45,000',
    'Save 12000',
  ])('flags %s', (text) => expect(statesAnAmount(text)).toBe(true));

  it.each([
    '10% off',
    'Winter offer: 15% off charters',
    'Book a helicopter tour',
    'Free upgrade on 2 seats',
  ])('lets %s through', (text) => expect(statesAnAmount(text)).toBe(false));
});
