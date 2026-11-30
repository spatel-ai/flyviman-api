export type AssistantRole = 'user' | 'assistant';

export interface AssistantMessage {
  role: AssistantRole;
  text: string;
}

/** What the assistant may offer the visitor to do next. */
export type AssistantActionKind =
  'SEARCH' | 'ENQUIRY' | 'WHATSAPP' | 'CANCELLATION_TERMS';

export interface AssistantReply {
  text: string;
  actions: { kind: AssistantActionKind }[];
}

/** The assistant could not answer; the chat shows its fixed fallback. */
export class AssistantUnavailableError extends Error {
  constructor(readonly reason: 'OFF' | 'TIMEOUT' | 'FAILED' | 'INVALID') {
    super(`Assistant unavailable: ${reason}`);
  }
}

/**
 * The homepage assistant. The last message is the visitor's question; earlier
 * ones are context. Implementations never see an email address or a long
 * number (masked by the chat module) and their answer is checked before it
 * is shown (`chat-gate.ts`).
 */
export abstract class AssistantProvider {
  /** Throws `AssistantUnavailableError` when no answer can be given. */
  abstract reply(messages: AssistantMessage[]): Promise<AssistantReply>;
}
