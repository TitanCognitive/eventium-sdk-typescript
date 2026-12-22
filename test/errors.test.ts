/** Error translation across all three dialects the gateway emits. */

import { describe, expect, it } from 'vitest';

import {
  APIConnectionError,
  APIResponseValidationError,
  APIStatusError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  errorFromResponse,
  Eventium,
  EventiumError,
  NotFoundError,
  parseRetryAfter,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ServiceUnavailableError,
  UnprocessableEntityError,
} from '../src/index.js';
import {
  BASE_URL,
  canonicalError,
  LIVE_401_BAD_KEY,
  LIVE_401_NO_CREDENTIAL,
  LIVE_405_UNROUTED,
  makeClient,
  MockGateway,
} from './helpers.js';

describe('the canonical eventium.error.v1 envelope', () => {
  it('is fully parsed', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 403,
      json: canonicalError('SCOPE_NOT_PERMITTED', 'This key may not read workspace scopes', {
        capability: 'workspace_read',
        details: { required_scope: 'workspace:read' },
      }),
    });
    const error = await makeClient(gateway)
      .me.scopes()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermissionDeniedError);
    const typed = error as PermissionDeniedError;
    expect(typed.status).toBe(403);
    expect(typed.code).toBe('SCOPE_NOT_PERMITTED');
    expect(typed.message).toBe('This key may not read workspace scopes');
    expect(typed.capability).toBe('workspace_read');
    expect(typed.details).toEqual({ required_scope: 'workspace:read' });
    expect(typed.requestId).toBe('11111111-2222-3333-4444-555555555555');
    expect(typed.retryable).toBe(false);
    expect(typed.retryableStated).toBe(true);
  });

  it('lets the server override the status default in both directions', async () => {
    // 400 is not in the transient set, but the server is the authority.
    const permissive = new MockGateway().route('GET', '/api/me/scopes', {
      status: 400,
      json: canonicalError('TRANSIENT_VALIDATION', 'try again', { retryable: true }),
    });
    const first = (await makeClient(permissive)
      .me.scopes()
      .catch((e: unknown) => e)) as APIStatusError;
    expect(first.retryable).toBe(true);
    expect(first.retryableStated).toBe(true);

    // The real production case: a 503 that is a fail-closed gate, not an
    // outage. Treating it as transient would retry forever.
    const gate = new MockGateway().route('GET', '/api/me/scopes', {
      status: 503,
      json: canonicalError('PLAN_LIMITS_NOT_CONFIGURED', 'Plan limits not configured'),
    });
    const second = (await makeClient(gate)
      .me.scopes()
      .catch((e: unknown) => e)) as APIStatusError;
    expect(second).toBeInstanceOf(ServiceUnavailableError);
    expect(second.retryable).toBe(false);
    expect(second.retryableStated).toBe(true);
  });
});

describe('the credential-layer dialect', () => {
  it('turns a flat error string into an AuthenticationError', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 401,
      json: LIVE_401_BAD_KEY,
    });
    const error = (await makeClient(gateway)
      .me.scopes()
      .catch((e: unknown) => e)) as AuthenticationError;
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe('Invalid API key');
    // No machine code was supplied, so a synthetic one is used and is clearly
    // synthetic rather than looking like a server code.
    expect(error.code).toBe('HTTP_401');
    expect(error.retryableStated).toBe(false);
  });

  it('handles the missing-credential variant', async () => {
    const gateway = new MockGateway().route('GET', '/api/chat/threads', {
      status: 401,
      json: LIVE_401_NO_CREDENTIAL,
    });
    const client = new Eventium({ baseUrl: BASE_URL, fetch: gateway.fetch, env: {} });
    await expect(client.chat.threads.list()).rejects.toThrow('Missing bearer token or API key');
  });

  it('keeps a detail field in details', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 403,
      json: {
        error: 'Sandbox key issuance is not authorized for anonymous callers',
        detail: 'Configure SANDBOX_ISSUER_SECRET and send X-Sandbox-Secret',
      },
    });
    const error = (await makeClient(gateway)
      .me.scopes()
      .catch((e: unknown) => e)) as PermissionDeniedError;
    expect(String(error.details.detail)).toContain('SANDBOX_ISSUER_SECRET');
  });
});

describe('the routing dialect', () => {
  it('does not present the framework numeric code as an error code', () => {
    const error = errorFromResponse(405, {}, LIVE_405_UNROUTED);
    expect(error.status).toBe(405);
    expect(error.code).toBe('HTTP_405');
    expect(error.message).toBe('The method is not allowed for the requested URL.');
  });

  it('is what an unrouted path produces through the client', async () => {
    const gateway = new MockGateway();
    const error = (await makeClient(gateway)
      .request({ method: 'GET', path: '/api/nope' })
      .catch((e: unknown) => e)) as APIStatusError;
    expect(error.status).toBe(405);
  });
});

describe('status to class mapping', () => {
  it.each([
    [400, BadRequestError],
    [401, AuthenticationError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [409, ConflictError],
    [422, UnprocessableEntityError],
    [429, RateLimitError],
    [500, ServerError],
    [502, ServerError],
    [503, ServiceUnavailableError],
    [504, ServerError],
    [418, APIStatusError],
  ])('maps %i to the documented class', (status, expected) => {
    const error = errorFromResponse(status, {}, { error: 'x' });
    expect(error).toBeInstanceOf(expected);
    expect(error.status).toBe(status);
  });

  it('makes every api error an EventiumError', () => {
    expect(errorFromResponse(500, {}, undefined, 'boom')).toBeInstanceOf(EventiumError);
  });

  it('quotes a non-json body in the message', () => {
    const error = errorFromResponse(502, {}, undefined, '<html>bad gateway</html>');
    expect(error.message).toContain('bad gateway');
    expect(error.body).toBe('<html>bad gateway</html>');
  });

  it('still produces a usable message for an empty body', () => {
    expect(errorFromResponse(500, {}, undefined, '').message).toBe('HTTP 500');
  });

  it('falls back to the response header for a request id', () => {
    expect(errorFromResponse(500, { 'x-request-id': 'hdr-123' }, { error: 'x' }).requestId).toBe(
      'hdr-123',
    );
  });

  it('formats usefully when printed', () => {
    const error = errorFromResponse(403, {}, canonicalError('NOPE', 'denied'));
    expect(error.toString()).toContain('[403 NOPE] denied');
    expect(error.toString()).toContain('request_id=');
  });
});

describe('Retry-After', () => {
  it.each([
    ['12', 12],
    ['0', 0],
    [' 3.5 ', 3.5],
  ])('parses delta-seconds %s', (raw, expected) => {
    expect(parseRetryAfter(raw)).toBe(expected);
  });

  it.each([null, undefined, '', '-1', 'soon', 'Wed, 21 Oct 2026 07:28:00 GMT'])(
    'ignores an unusable value: %s',
    (raw) => {
      // The HTTP-date form is deliberately not honoured; acting on it means
      // trusting the client clock.
      expect(parseRetryAfter(raw)).toBeUndefined();
    },
  );

  it('is exposed on a rate limit error', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 429,
      json: canonicalError('RATE_LIMITED', 'slow down', { retryable: true }),
      headers: { 'retry-after': '7' },
    });
    const error = (await makeClient(gateway)
      .me.scopes()
      .catch((e: unknown) => e)) as RateLimitError;
    expect(error.retryAfter).toBe(7);
  });
});

describe('transport failures', () => {
  it('becomes an APIConnectionError, not a timeout', async () => {
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      maxRetries: 0,
      env: {},
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    const error = (await client.health.check().catch((e: unknown) => e)) as APIConnectionError;
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error).not.toBeInstanceOf(APITimeoutError);
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it('becomes an APITimeoutError when the budget elapses', async () => {
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      maxRetries: 0,
      timeout: 20,
      env: {},
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await expect(client.health.check()).rejects.toBeInstanceOf(APITimeoutError);
  });

  it('reports a caller abort separately from a timeout', async () => {
    const controller = new AbortController();
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      maxRetries: 0,
      env: {},
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const promise = client.health.check({ signal: controller.signal });
    controller.abort();
    const error = (await promise.catch((e: unknown) => e)) as Error;
    expect(error.name).toBe('APIAbortError');
  });
});

describe('response validation', () => {
  it('rejects a non-json success body', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', { text: 'not json at all' });
    await expect(makeClient(gateway).health.check()).rejects.toBeInstanceOf(
      APIResponseValidationError,
    );
  });
});
