import type {
  AssistantActionKind,
  AssistantReply,
} from '../../integrations/assistant/assistant.provider.js';

export const FALLBACK_TEXT =
  'I cannot answer that here. Search your trip to see what is available, or send an enquiry and our team will help.';

export interface ChatAction {
  kind: AssistantActionKind;
  label: string;
  path: string;
}

/** Our own links and labels: the assistant only picks a kind. */
const ACTIONS: Record<AssistantActionKind, Omit<ChatAction, 'kind'>> = {
  SEARCH: { label: 'Search flights', path: '/search' },
  ENQUIRY: { label: 'Send an enquiry', path: '/contact' },
  // The web app swaps in the WhatsApp link when the site has one.
  WHATSAPP: { label: 'Message us on WhatsApp', path: '/contact' },
  CANCELLATION_TERMS: { label: 'Read the terms', path: '/legal/terms' },
};

export function toAction(kind: AssistantActionKind): ChatAction {
  return { kind, ...ACTIONS[kind] };
}

export const FALLBACK_ACTIONS: ChatAction[] = [toAction('SEARCH')];

const URL_LIKE =
  /https?:|www\.|\/\/|\b[a-z0-9-]+\.(?:com|net|org|io|in|co|app|dev|ai|me|ly|xyz|info)\b/i;
const AMOUNT_LIKE = new RegExp(
  [
    '[₹$€£]',
    '\\b(?:rs|inr|usd|eur|gbp|rupees?|dollars?|euros?)\\b',
    '\\d[\\d,.]*\\s*(?:lakhs?|lacs?|crores?|cr|k|m|mn|thousand|million)\\b',
    '\\d{1,3}(?:,\\d{2,3})+',
    '\\d{4,}',
  ].join('|'),
  'i',
);

/** True when the reply names a link or an amount. */
export function breaksTheRules(text: string): boolean {
  return URL_LIKE.test(text) || AMOUNT_LIKE.test(text);
}

/**
 * The last check before a reply is shown. The bot never states an amount
 * (business rule 1: a price is always labelled, and only the pricing engine
 * produces one) and never sends the visitor to an address we did not choose.
 */
export function gate(reply: AssistantReply): {
  text: string;
  actions: ChatAction[];
  replaced: boolean;
} {
  if (breaksTheRules(reply.text)) {
    return { text: FALLBACK_TEXT, actions: FALLBACK_ACTIONS, replaced: true };
  }
  const seen = new Set<AssistantActionKind>();
  const actions: ChatAction[] = [];
  for (const { kind } of reply.actions) {
    if (!(kind in ACTIONS) || seen.has(kind)) continue;
    seen.add(kind);
    actions.push(toAction(kind));
  }
  return { text: reply.text, actions, replaced: false };
}

/** Emails and long digit runs (phone, card, passport numbers) never leave. */
export function mask(text: string): string {
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\d(?:[\s.-]?\d){5,}/g, '[number]');
}
