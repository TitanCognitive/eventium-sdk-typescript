/** Retry behaviour: what is replayed, what is not, and how long it waits. */

import { describe, expect, it } from 'vitest';

import {
  APITimeoutError,
  backoffMs,
  errorFromResponse,
  Eventium,
  ServerError,
  ServiceUnavailableError,
  shouldRetryConnection,
  shouldRetryStatus,
  type ResolvedRetry,
} from '../src/index.js';
import {
  BASE_URL,
  canonicalError,
  makeClient,
  makeRetryingClient,
  MockGateway,
  UUID_RE,
} from './helpers.js';

const POLICY: ResolvedRetry = {
  maxRetries: 3,
  initialBackoffMs: 500,
  maxBackoffMs: 8_000,
  maxRetryAfterMs: 30_000,
};

describe('the decision table', () => {
  it('retries a safe method on a transient status', () => {
    expect(shouldRetryStatus(errorFromResponse(503, {}, undefined, ''), 'GET')).toBe(true);
  });

  it('does not retry a bare POST on a transient status', () => {
    // The request may already have been applied. A silent duplicate is worse
    // than an error the caller can see.
    expect(shouldRetryStatus(errorFromResponse(503, {}, undefined, ''), 'POST')).toBe(false);
  });

  it('retries a POST when the server states retryable', () => {
    const error = errorFromResponse(503, {}, canonicalError('UPSTREAM_BUSY', 'busy', { retryable: true }));
    expect(shouldRetryStatus(error, 'POST')).toBe(true);
  });

  it('retries a POST when an idempotency key was supplied', () => {
    expect(shouldRetryStatus(errorFromResponse(503, {}, undefined, ''), 'POST', 'abc')).toBe(true);
  });

  it('honours a server statement of not-retryable even for GET', () => {
    const error = errorFromResponse(
      503,
      {},
      canonicalError('PLAN_LIMITS_NOT_CONFIGURED', 'gate', { retryable: false }),
    );
    expect(shouldRetryStatus(error, 'GET')).toBe(false);
  });

  it.each([400, 401, 403, 404, 409, 422])('does not retry %i', (status) => {
    expect(shouldRetryStatus(errorFromResponse(status, {}, undefined, ''), 'GET')).toBe(false);
  });

  it.each([408, 425, 429, 500, 502, 503, 504])('retries %i for GET', (status) => {
    expect(shouldRetryStatus(errorFromResponse(status, {}, undefined, ''), 'GET')).toBe(true);
  });

  it('applies the same rule to connection failures', () => {
    expect(shouldRetryConnection('GET')).toBe(true);
    expect(shouldRetryConnection('DELETE')).toBe(false);
    expect(shouldRetryConnection('DELETE', 'k')).toBe(true);
  });
});

describe('backoff', () => {
  it('is bounded and jittered', () => {
    const draws: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      for (let i = 0; i < 40; i += 1) draws.push(backoffMs(POLICY, attempt));
    }
    expect(draws.every((d) => d >= 0 && d <= POLICY.maxBackoffMs)).toBe(true);
    // Full jitter: the draws must not all be the ceiling, or they would not
    // spread a thundering herd out at all.
    expect(new Set(draws.map((d) => Math.round(d))).size).toBeGreaterThan(10);
  });

  it('grows exponentially then caps', () => {
    const policy: ResolvedRetry = { ...POLICY, initialBackoffMs: 1_000, maxBackoffMs: 4_000 };
    const ceiling = (attempt: number): number =>
      Math.max(...Array.from({ length: 200 }, () => backoffMs(policy, attempt)));
    expect(ceiling(0)).toBeLessThanOrEqual(1_000);
    expect(ceiling(1)).toBeLessThanOrEqual(2_000);
    expect(ceiling(9)).toBeLessThanOrEqual(4_000);
  });

  it('honours Retry-After exactly when within the cap', () => {
    expect(backoffMs(POLICY, 0, 7)).toBe(7_000);
  });

  it('falls back to backoff for an excessive Retry-After', () => {
    // Blocking the caller for ten minutes is not politeness.
    expect(backoffMs(POLICY, 0, 600)).toBeLessThanOrEqual(500);
  });
});

describe('end to end', () => {
  it('retries transient failures until success', async () => {
    const gateway = new MockGateway().routeSequence('GET', '/api/me/scopes', [
      { status: 503, json: { error: 'down' } },
      { status: 503, json: { error: 'down' } },
      { status: 200, json: { scopes: [] } },
    ]);
    await makeRetryingClient(gateway).me.scopes();
    expect(gateway.count('GET', '/api/me/scopes')).toBe(3);
  });

  it('bounds retries and raises the last error', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 503,
      json: { error: 'still down' },
    });
    await expect(makeRetryingClient(gateway, 2).me.scopes()).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(gateway.count('GET', '/api/me/scopes')).toBe(3); // 1 attempt + 2 retries
  });

  it('sends exactly one request with maxRetries 0', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 503,
      json: { error: 'down' },
    });
    await expect(makeClient(gateway).me.scopes()).rejects.toThrow();
    expect(gateway.count('GET', '/api/me/scopes')).toBe(1);
  });

  it('sends a POST whose key the SDK minted exactly once, despite the header', async () => {
    // THE CONTROL FOR THE MOST DANGEROUS PART OF THE 0.1.3 HEADER CHANGE.
    // The transport now puts an `Idempotency-Key` on every non-safe request.
    // `shouldRetryStatus` grants retry eligibility on the presence of a key,
    // so if the MINTED key reached that predicate this SDK would silently
    // begin auto-retrying POSTs on every path -- including the paths where
    // there is no evidence the server holds a claim to deduplicate against,
    // making the "retry" a genuine duplicate write.
    //
    // So: header present, retry still refused. Both halves are asserted,
    // because asserting only the count would pass just as well if the header
    // had quietly stopped being sent.
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', {
      status: 503,
      json: { error: 'down' },
    });
    await expect(makeRetryingClient(gateway).documents.ingest({ content: 'hello' })).rejects.toThrow();
    expect(gateway.count('POST', '/api/documents/ingest')).toBe(1);
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);
  });

  it('retries a POST that carries an idempotency key', async () => {
    const gateway = new MockGateway().routeSequence('POST', '/api/media/uploads/init', [
      { status: 503, json: { error: 'down' } },
      { status: 200, json: { upload_id: 'u1' } },
    ]);
    await makeRetryingClient(gateway).media.initUpload(
      { filename: 'a.png' },
      { idempotencyKey: 'once-only' },
    );
    expect(gateway.count('POST', '/api/media/uploads/init')).toBe(2);
    expect(gateway.last.headers['idempotency-key']).toBe('once-only');
  });

  it('uses the servers Retry-After on a rate limit', async () => {
    const gateway = new MockGateway().routeSequence(
      'GET',
      '/api/webhooks/deliveries',
      [
        {
          status: 429,
          json: canonicalError('RATE_LIMITED', 'slow', { retryable: true }),
          headers: { 'retry-after': '0.005' },
        },
        { status: 200, json: { deliveries: [] } },
      ],
    );
    await expect(makeRetryingClient(gateway).webhooks.deliveries()).resolves.toEqual([]);
    expect(gateway.count('GET', '/api/webhooks/deliveries')).toBe(2);
  });

  it('retries connection errors for a safe method', async () => {
    let attempts = 0;
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      env: {},
      retry: { maxRetries: 3, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: () => {
        attempts += 1;
        if (attempts < 3) return Promise.reject(new TypeError('fetch failed'));
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'ok' }), {
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    await client.health.check();
    expect(attempts).toBe(3);
  });

  it('retries timeouts then surfaces a timeout error', async () => {
    let attempts = 0;
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      env: {},
      timeout: 15,
      retry: { maxRetries: 2, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: (_input, init) => {
        attempts += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    });
    await expect(client.health.check()).rejects.toBeInstanceOf(APITimeoutError);
    expect(attempts).toBe(3);
  });

  it('does not retry a 502 on a POST', async () => {
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', {
      status: 502,
      json: { error: 'bad gateway' },
    });
    await expect(
      makeRetryingClient(gateway).documents.ingest({ content: 'x' }),
    ).rejects.toBeInstanceOf(ServerError);
    expect(gateway.count('POST', '/api/documents/ingest')).toBe(1);
  });
});
