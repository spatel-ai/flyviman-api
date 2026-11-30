import {
  AssistantProvider,
  AssistantUnavailableError,
  type AssistantActionKind,
  type AssistantMessage,
  type AssistantReply,
} from './assistant.provider.js';

const KINDS: readonly AssistantActionKind[] = [
  'SEARCH',
  'ENQUIRY',
  'WHATSAPP',
  'CANCELLATION_TERMS',
];
const TIMEOUT_MS = 8000;
const MAX_TEXT = 2000;

/**
 * The assistant service (`POST {url}/reply`, bearer token). 8-second timeout
 * and one retry for a timeout, no connection or a 5xx. Only the status or the
 * error class is kept in the error, never a body, so nothing the visitor
 * wrote or the service answered reaches a log. The answer is reduced to
 * `{ text, actions: [{ kind }] }`; anything else is `INVALID`.
 */
export class HttpAssistantProvider extends AssistantProvider {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
  }

  async reply(messages: AssistantMessage[]): Promise<AssistantReply> {
    let failure: AssistantUnavailableError | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.call(messages);
      } catch (error) {
        if (!(error instanceof AssistantUnavailableError)) throw error;
        failure = error;
        // Retrying cannot fix an answer in the wrong shape.
        if (error.reason === 'INVALID') break;
      }
    }
    throw failure!;
  }

  private async call(messages: AssistantMessage[]): Promise<AssistantReply> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.url.replace(/\/+$/, '')}/reply`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ messages }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const timeout = error instanceof Error && error.name === 'TimeoutError';
      throw new AssistantUnavailableError(timeout ? 'TIMEOUT' : 'FAILED');
    }
    if (!response.ok) throw new AssistantUnavailableError('FAILED');
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AssistantUnavailableError('INVALID');
    }
    return this.parse(body);
  }

  private parse(body: unknown): AssistantReply {
    const record = body as { text?: unknown; actions?: unknown } | null;
    if (
      !record ||
      typeof record.text !== 'string' ||
      record.text.length === 0 ||
      record.text.length > MAX_TEXT
    ) {
      throw new AssistantUnavailableError('INVALID');
    }
    const actions: AssistantReply['actions'] = [];
    if (Array.isArray(record.actions)) {
      for (const item of record.actions as { kind?: unknown }[]) {
        const kind = item?.kind as AssistantActionKind;
        if (KINDS.includes(kind) && !actions.some((a) => a.kind === kind)) {
          actions.push({ kind });
        }
      }
    }
    return { text: record.text, actions };
  }
}
