/**
 * Error translation across every dialect the gateway emits.
 *
 * Said "all three dialects" until a FOURTH was measured: a flat `error`
 * string with the machine-readable fields as TOP-LEVEL SIBLINGS
 * (`code`/`reason`/`retryable`) rather than nested. The three-dialect framing
 * is what hid it — a string `error` was treated as meaning the response
 * carried no structure.
 */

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

describe('the FLAT dialect with top-level siblings', () => {
  // A fourth dialect: `error` is a STRING, and the machine-readable fields sit
  // BESIDE it (`code` / `reason` / `retryable`) rather than nested. The reader
  // keyed its whole decision on `error` being an object, so a string `error`
  // was treated as meaning the response carried no structure at all.
  //
  // Found in the Python SDK first and fixed there as c202463; this is the same
  // two defects in this client. Phase 3 found a THIRD instance in the DevTools
  // runtime, where the flat branch also discarded `code` — so the three
  // clients diverged rather than sharing one shape, and "one of them has it"
  // was not a safe inference about the others.

  it('a flat retryable:false beats a transient status', () => {
    // The webhooks-disabled handler, verbatim in shape: app.py:13584.
    // 503 is in RETRYABLE_STATUSES, so before this was read the client
    // reported retryable=true while the server had explicitly said false —
    // fail-OPEN toward retry, against a handler whose own docstring says
    // "retrying this never helps".
    const error = errorFromResponse(503, {}, {
      error: 'Webhooks are not enabled.',
      code: 'WEBHOOKS_DISABLED',
      detail: 'not transient: the backing tables are not present',
      retryable: false,
    });
    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(true);
    expect(error.code).toBe('WEBHOOKS_DISABLED');
  });

  it('a flat retryable:true is stated, not merely guessed', () => {
    // The positive control the previous arm needs: without it, hard-coding
    // retryable=false for the flat dialect would pass. 503 is deliberately
    // reused so the OUTCOME matches the status default while the PROVENANCE
    // does not — retryableStated is the only thing separating a field that
    // was read from a guess that was lucky.
    const error = errorFromResponse(503, {}, {
      error: 'Entitlement check unavailable',
      reason: 'atlas_entitlement_unverified',
      retryable: true,
    });
    expect(error.retryable).toBe(true);
    expect(error.retryableStated).toBe(true);
  });

  it('a machine-readable reason becomes the code', () => {
    // The Atlas 403: a `reason` and NO `code` at all. Previously `code` fell
    // back to the synthetic HTTP_403 and the reason was dropped entirely —
    // not even into details — so a consumer could not distinguish a missing
    // Atlas entitlement from any other 403.
    const error = errorFromResponse(403, {}, {
      error: 'Atlas access required',
      reason: 'atlas_entitlement_absent',
      detail: 'Atlas memory is a commercial entitlement',
    });
    expect(error.code).toBe('atlas_entitlement_absent');
    expect(error.message).toBe('Atlas access required');
    expect(error.details.detail).toBe('Atlas memory is a commercial entitlement');
  });

  it.each([
    'Daily limit reached',
    'Monthly limit reached',
    'Daily sandbox limit reached',
    'Heuristic fallback route.',
    'empty question',
    'not visible',
    'trigger not matched',
    'missing tool_name',
  ])('a PROSE reason is not promoted to the code: %s', (prose) => {
    // The guard that makes the previous arm safe to have written. `reason` is
    // overloaded: measured server-side it carries machine codes AND human
    // sentences, every string here taken from a handler verbatim. Promoting
    // prose into `code` would put a sentence in the field consumers branch
    // on — the same error already refused for the framework's numeric code.
    //
    // It is PRESERVED rather than dropped: the server did say it, and
    // discarding it to avoid misfiling it would lose information in order to
    // fix a labelling problem.
    const error = errorFromResponse(429, {}, { error: 'no', reason: prose });
    expect(error.code).toBe('HTTP_429');
    expect(error.details.reason).toBe(prose);
  });

  it('an explicit code wins over a machine-readable reason', () => {
    // The one case where the two genuinely compete, so precedence has to be a
    // decision rather than whichever branch happens to run first.
    const error = errorFromResponse(403, {}, {
      error: 'no',
      code: 'EXPLICIT_CODE',
      reason: 'other_reason',
    });
    expect(error.code).toBe('EXPLICIT_CODE');
    expect(error.details.reason).toBe('other_reason');
  });

  it('a nested retryable still wins over a top-level one', () => {
    // The canonical envelope must not be weakened by the new top-level read:
    // it is part of the versioned eventium.error.v1 envelope and the
    // top-level copy is not.
    const error = errorFromResponse(503, {}, {
      error: {
        schema_version: 'eventium.error.v1',
        code: 'NESTED',
        message: 'nested wins',
        retryable: false,
      },
      retryable: true,
    });
    expect(error.retryable).toBe(false);
    expect(error.code).toBe('NESTED');
  });

  it('a non-boolean retryable is ignored rather than coerced', () => {
    // Truthiness would read the string "false" as true — the worst available
    // answer, since it is both wrong and sourced from the server. A malformed
    // field falls back to the status default with retryableStated false,
    // which is the honest report: the server stated nothing usable.
    for (const bad of ['false', 'true', 0, 1, null, [], {}]) {
      const error = errorFromResponse(503, {}, { error: 'x', retryable: bad });
      expect(error.retryable).toBe(true);
      expect(error.retryableStated).toBe(false);
    }
  });
});
