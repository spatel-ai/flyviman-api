import { vi } from 'vitest';
import { AssistantUnavailableError } from './assistant.provider.js';
import { HttpAssistantProvider } from './http-assistant.provider.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe('HttpAssistantProvider', () => {
  const messages = [{ role: 'user' as const, text: 'hello' }];

  it('posts to /reply with the bearer token and keeps only known fields', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      json({
        text: 'Hi',
        actions: [{ kind: 'SEARCH', url: 'https://evil' }, { kind: 'X' }],
        extra: 1,
      }),
    );
    const provider = new HttpAssistantProvider(
      'https://a.test/',
      's3cret',
      fetcher,
    );
    await expect(provider.reply(messages)).resolves.toEqual({
      text: 'Hi',
      actions: [{ kind: 'SEARCH' }],
    });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://a.test/reply');
    expect(init.headers.Authorization).toBe('Bearer s3cret');
  });

  it('retries once on a 5xx, then reports FAILED', async () => {
    const fetcher = vi.fn().mockResolvedValue(json({}, 503));
    const provider = new HttpAssistantProvider('https://a.test', 't', fetcher);
    await expect(provider.reply(messages)).rejects.toMatchObject({
      reason: 'FAILED',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 404, 422, 429])(
    'does not retry a %i, and reports FAILED',
    async (status) => {
      const fetcher = vi.fn().mockResolvedValue(json({}, status));
      const provider = new HttpAssistantProvider(
        'https://a.test',
        't',
        fetcher,
      );
      await expect(provider.reply(messages)).rejects.toMatchObject({
        reason: 'FAILED',
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it('retries once when the connection fails', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json({ text: 'Hi', actions: [] }));
    const provider = new HttpAssistantProvider('https://a.test', 't', fetcher);
    await expect(provider.reply(messages)).resolves.toEqual({
      text: 'Hi',
      actions: [],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('refuses an answer over 16 KB without retrying, declared or not', async () => {
    // A valid reply padded with a field we would otherwise ignore.
    const big = JSON.stringify({
      text: 'Hi',
      actions: [],
      padding: 'x'.repeat(17_000),
    });
    const chunked = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const bytes = new TextEncoder().encode(big);
            for (let i = 0; i < bytes.length; i += 4096) {
              controller.enqueue(bytes.slice(i, i + 4096));
            }
            controller.close();
          },
        }),
      );
    const declared = () =>
      new Response(big, {
        headers: { 'content-length': String(big.length) },
      });
    for (const answer of [declared, chunked]) {
      const fetcher = vi
        .fn()
        .mockImplementation(() => Promise.resolve(answer()));
      const provider = new HttpAssistantProvider(
        'https://a.test',
        't',
        fetcher,
      );
      await expect(provider.reply(messages)).rejects.toMatchObject({
        reason: 'INVALID',
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it('maps a timeout, and does not retry a malformed answer', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const slow = vi.fn().mockRejectedValue(timeout);
    await expect(
      new HttpAssistantProvider('https://a.test', 't', slow).reply(messages),
    ).rejects.toMatchObject({ reason: 'TIMEOUT' });
    const bad = vi.fn().mockResolvedValue(json({ nope: true }));
    await expect(
      new HttpAssistantProvider('https://a.test', 't', bad).reply(messages),
    ).rejects.toBeInstanceOf(AssistantUnavailableError);
    expect(bad).toHaveBeenCalledTimes(1);
  });
});
