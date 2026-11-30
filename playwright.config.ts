import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.PORT ?? 4000);
const ORIGIN = `http://localhost:${PORT}`;
const STRICT_ORIGIN = `http://localhost:${PORT + 1}`;
/** A proof-of-concept server: production, no dev tools, sink and local disk. */
export const POC_ORIGIN = `http://localhost:${PORT + 2}`;
/**
 * Shared with the web host on a hosted deployment: it signs the visitor's
 * address (`e2e/support/visitor.ts`). Set on every server; production
 * refuses to start without it unless COOKIE_DOMAIN is set.
 */
export const WEB_PROXY_SECRET = 'e2e-web-proxy-secret-of-32-characters-or-more';
/**
 * The three servers share one Redis database but have different limits, so
 * each counts under its own rate-limit prefix; the run's own prefix keeps a
 * rerun from inheriting the last run's counts, as a restart once did.
 */
const RATE_LIMIT_RUN = `e2e-${Date.now().toString(36)}`;

/**
 * API integration tests. They call the running API over HTTP through
 * Playwright's request client; no browser is involved.
 * Conventions: ../docs/testing-strategy.md
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    // Trailing slash matters: tests request relative paths such as `health`.
    baseURL: `${ORIGIN}/api/v1/`,
    extraHTTPHeaders: { Accept: 'application/json' },
  },
  // Both need PostgreSQL and Redis running (`npm run db:up`).
  webServer: [
    {
      // Main server: applies migrations, seeds the local accounts, and runs
      // with rate limits out of the way so tests can sign in freely.
      command:
        'npm run build && npx prisma migrate deploy && node dist/seed.js && npm run start:prod',
      url: `${ORIGIN}/api/v1/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        NODE_ENV: 'test',
        ENABLE_DEV_TOOLS: 'true',
        // Tests always use the mock, whatever a developer's .env says.
        MESSAGING_PROVIDER: 'mock',
        PORT: String(PORT),
        RATE_LIMIT_KEY_PREFIX: `${RATE_LIMIT_RUN}-main`,
        RATE_LIMIT_AUTH_PER_MINUTE: '100000',
        RATE_LIMIT_BOOKING_PER_WINDOW: '100000',
        RATE_LIMIT_CHAT_PER_MINUTE: '100000',
        RATE_LIMIT_DEFAULT_PER_MINUTE: '100000',
        RATE_LIMIT_ENQUIRY_PER_WINDOW: '100000',
        RATE_LIMIT_SEARCH_PER_MINUTE: '100000',
        RATE_LIMIT_WEBHOOK_PER_MINUTE: '100000',
        REFRESH_ROTATION_GRACE_SECONDS: '0',
        // The 30-day session test must not depend on a developer's .env.
        SESSION_MAX_AGE_DAYS: '30',
        REFRESH_TOKEN_TTL_DAYS: '30',
        WEB_PROXY_SECRET,
        OTP_RESEND_COOLDOWN_SECONDS: '0',
        OTP_MAX_PER_HOUR: '100000',
        // A timed-out airline supplier is tested (scheduled-search.e2e.ts).
        AIRLINE_TIMEOUT_MS: '1500',
      },
    },
    {
      // Second server with the real limits and grace period, for the
      // rate-limit tests and racing refreshes (e2e/auth.e2e.ts).
      command: `until [ -f dist/main.js ] && curl -sf ${ORIGIN}/api/v1/health >/dev/null; do sleep 1; done; npm run start:prod`,
      url: `${STRICT_ORIGIN}/api/v1/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        NODE_ENV: 'test',
        ENABLE_DEV_TOOLS: 'true',
        MESSAGING_PROVIDER: 'mock',
        PORT: String(PORT + 1),
        RATE_LIMIT_KEY_PREFIX: `${RATE_LIMIT_RUN}-strict`,
        WEB_PROXY_SECRET,
      },
    },
    {
      // Third server as a proof-of-concept host runs it (D-064): production,
      // development tools off, messages discarded, files on local disk.
      command: `until [ -f dist/main.js ] && curl -sf ${ORIGIN}/api/v1/health >/dev/null; do sleep 1; done; npm run start:prod`,
      url: `${POC_ORIGIN}/api/v1/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        NODE_ENV: 'production',
        ENABLE_DEV_TOOLS: 'false',
        MESSAGING_PROVIDER: 'sink',
        STORAGE_PROVIDER: 'local',
        API_PUBLIC_URL: POC_ORIGIN,
        WEB_ORIGIN: 'https://flyviman-web.example.com',
        // Production needs its own payment secrets (never the defaults).
        PAYMENT_KEY_SECRET: 'e2e-poc-payment-key-secret',
        PAYMENT_WEBHOOK_SECRET: 'e2e-poc-payment-webhook-secret',
        // Proxied (no COOKIE_DOMAIN), so production needs the shared secret.
        WEB_PROXY_SECRET,
        PORT: String(PORT + 2),
        RATE_LIMIT_KEY_PREFIX: `${RATE_LIMIT_RUN}-poc`,
      },
    },
  ],
});
