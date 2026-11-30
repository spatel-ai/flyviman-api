import { breaksTheRules, gate, mask } from './chat-gate.js';

describe('gate', () => {
  it.each([
    'It costs ₹5,000',
    'About Rs. 40000 an hour',
    'Around INR 4 lakh',
    'From 12 lakhs',
    'roughly 2 crore',
    'about 50k',
    '$1,200',
    'Visit https://x.io',
    'see www.example.org',
    'go to flyviman.com/charter',
    'Priced at 120,000',
    // Any host with a path, whatever its ending.
    'book at cheap-jets.travel/deals',
    'see flights.aero/offers',
    'http://10.0.0.1',
    // Amounts in words.
    'about five lakh',
    'two and a half crore',
    'a few lakhs per hour',
    'twenty thousand rupees',
    'fifty thousand INR',
    'ten million Rs',
    'a hundred ₹',
    'three crores',
  ])('replaces %s with the fallback and a search action', (text) => {
    expect(breaksTheRules(text)).toBe(true);
    const out = gate({ text, actions: [{ kind: 'WHATSAPP' }] });
    expect(out.replaced).toBe(true);
    expect(out.actions.map((a) => a.kind)).toEqual(['SEARCH']);
    expect(out.text).not.toContain(text);
  });

  it.each([
    'Empty legs are one-way flights that would otherwise fly empty.',
    'A thousand thanks for asking. Search your route to see options.',
    'Most charters seat four to eight people.',
  ])('keeps %s', (text) => expect(breaksTheRules(text)).toBe(false));

  it('keeps a clean reply, maps actions to our own links and drops repeats', () => {
    const out = gate({
      text: 'Call 112 for an emergency. Empty legs are cheaper than a full charter.',
      actions: [
        { kind: 'CANCELLATION_TERMS' },
        { kind: 'CANCELLATION_TERMS' },
        { kind: 'ENQUIRY' },
        { kind: 'EVIL' as never },
      ],
    });
    expect(out.replaced).toBe(false);
    expect(out.actions).toEqual([
      {
        kind: 'CANCELLATION_TERMS',
        label: 'Read the terms',
        path: '/legal/terms',
      },
      { kind: 'ENQUIRY', label: 'Send an enquiry', path: '/contact' },
    ]);
  });
});

describe('mask', () => {
  it('hides emails and digit runs of six or more, however spaced', () => {
    expect(mask('mail asha@example.com or +91 98765 43210 now')).toBe(
      'mail [email] or +[number] now',
    );
    expect(mask('passport 1234567')).toBe('passport [number]');
  });

  it('keeps short numbers', () => {
    expect(mask('6 of us, 2 bags, dial 112')).toBe('6 of us, 2 bags, dial 112');
  });
});
