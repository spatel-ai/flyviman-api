import {
  AssistantProvider,
  type AssistantMessage,
  type AssistantReply,
} from './assistant.provider.js';

/** Answers from the site's FAQs. Never states an amount or a link. */
const INTENTS: {
  words: RegExp;
  text: string;
  actions: AssistantReply['actions'];
}[] = [
  {
    words: /\b(price|prices|pricing|cost|costs|quote|fare|rate|rates)\b/i,
    text: 'Charter prices depend on the route, aircraft, dates and demand. Search your trip to see an indicative estimate, or send an enquiry and our team will come back with a quote.',
    actions: [{ kind: 'SEARCH' }, { kind: 'ENQUIRY' }],
  },
  {
    words: /\b(empty legs?|one-?way|discounted)\b/i,
    text: 'Empty legs are repositioning flights an operator would otherwise fly without passengers, so they can be offered at a lower price. Availability changes quickly: search to see what is open now.',
    actions: [{ kind: 'SEARCH' }],
  },
  {
    words: /\b(cancel|cancellation|refund|refunds)\b/i,
    text: 'Cancellation conditions are shown before you commit to a booking, and they depend on the aircraft and operator. You can read the general terms here.',
    actions: [{ kind: 'CANCELLATION_TERMS' }],
  },
  {
    words: /\b(contact|call|phone|whatsapp|talk|speak|human|team)\b/i,
    text: 'Our flight operations team can help directly. Send an enquiry or message us on WhatsApp.',
    actions: [{ kind: 'ENQUIRY' }, { kind: 'WHATSAPP' }],
  },
];

const DEFAULT_REPLY: AssistantReply = {
  text: 'I can help with charter, empty legs, cancellation terms and getting in touch with our team. What would you like to know?',
  actions: [{ kind: 'SEARCH' }, { kind: 'ENQUIRY' }],
};

/**
 * A reply the chat must refuse to show (it has an amount and a link). Only
 * with development tools on, so the safety check can be tested end to end.
 */
export const UNSAFE_REPLY_TRIGGER = 'debug:unsafe-reply';

export class MockAssistantProvider extends AssistantProvider {
  constructor(private readonly devHooks = false) {
    super();
  }

  reply(messages: AssistantMessage[]): Promise<AssistantReply> {
    const question = [...messages].reverse().find((m) => m.role === 'user');
    const text = question?.text ?? '';
    if (this.devHooks && text.includes(UNSAFE_REPLY_TRIGGER)) {
      return Promise.resolve({
        text: 'It costs ₹5,000 https://x.io',
        actions: [{ kind: 'WHATSAPP' }],
      });
    }
    const match = INTENTS.find((intent) => intent.words.test(text));
    return Promise.resolve(
      match ? { text: match.text, actions: match.actions } : DEFAULT_REPLY,
    );
  }
}
