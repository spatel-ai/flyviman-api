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
