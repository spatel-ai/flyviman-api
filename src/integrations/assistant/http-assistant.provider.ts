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
/** A reply is a sentence or two; anything larger is refused unread. */
const MAX_BODY_BYTES = 16 * 1024;

/** A failure worth one more try: no connection, a timeout or a 5xx. */
class RetryableError extends AssistantUnavailableError {}

/**
 * The assistant service (`POST {url}/reply`, bearer token). 8-second timeout
 * and one retry for a timeout, no connection or a 5xx, never for a 4xx. The
 * body is read up to 16 KB; a larger one is `INVALID`. Only the status or the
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
        // Retrying cannot fix a refusal or an answer in the wrong shape.
        if (!(error instanceof RetryableError)) break;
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
      throw new RetryableError(timeout ? 'TIMEOUT' : 'FAILED');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw response.status >= 500
        ? new RetryableError('FAILED')
        : new AssistantUnavailableError('FAILED');
    }
    let body: unknown;
    try {
      body = JSON.parse(await this.readCapped(response));
    } catch {
      throw new AssistantUnavailableError('INVALID');
    }
    return this.parse(body);
  }

  /** The body as text, refused past `MAX_BODY_BYTES` however it is sent. */
  private async readCapped(response: Response): Promise<string> {
    if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
      await response.body?.cancel();
      throw new Error('too large');
    }
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error('too large');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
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
