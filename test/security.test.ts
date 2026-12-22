/** Security properties that are enforced in code, not only documented. */

import { inspect } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertBrowserSafe,
  Eventium,
  EventiumConfigError,
  isBrowserLike,
  mask,
  redactBody,
  redactHeaders,
  redirectIsSafe,
  UnexpectedRedirectError,
} from '../src/index.js';
import { BASE_URL, jsonResponse, makeClient, MockGateway , urlOf } from './helpers.js';

describe('masking', () => {
  it('keeps a prefix and a length but not the secret', () => {
    const masked = mask('evk_live_abcdefghijklmnop');
    expect(masked.startsWith('evk_')).toBe(true);
    expect(masked).not.toContain('abcdefghijklmnop');
    expect(masked).toContain('len=25');
  });

  it('distinguishes absent from empty', () => {
    expect(mask(null)).toBe('[REDACTED]');
    expect(mask(undefined)).toBe('[REDACTED]');
    expect(mask('')).toBe('[empty]');
  });

  it('does not leak a short secret as a prefix', () => {
    expect(mask('abc')).not.toContain('abc');
  });
});

describe('redaction', () => {
  it('redacts credential headers and leaves the rest readable', () => {
    const redacted = redactHeaders({
      'X-Api-Key': 'evk_secret_value_here',
      Authorization: 'Bearer jwt.secret.value',
      Cookie: 'session=abc',
      'X-CSRF-Token': 'csrf-abc',
      'Content-Type': 'application/json',
      'X-Tenant': 'acme',
    });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain('evk_secret_value_here');
    expect(text).not.toContain('jwt.secret.value');
    expect(text).not.toContain('session=abc');
    expect(text).not.toContain('csrf-abc');
    // Non-secret headers are untouched, or the log becomes useless.
    expect(redacted['Content-Type']).toBe('application/json');
    expect(redacted['X-Tenant']).toBe('acme');
  });

  it('is case-insensitive about header names', () => {
    expect(JSON.stringify(redactHeaders({ 'x-api-key': 's3cret' }))).not.toContain('s3cret');
  });

  it('works on a Headers instance', () => {
    const headers = new Headers({ 'x-api-key': 's3cret', accept: 'application/json' });
    const redacted = redactHeaders(headers);
    expect(JSON.stringify(redacted)).not.toContain('s3cret');
    expect(redacted.accept).toBe('application/json');
  });

  it('redacts secret body fields at any depth', () => {
    const redacted = redactBody({
      name: 'ci-key',
      key: 'evk_returned_secret',
      nested: { password: 'hunter2', list: [{ access_token: 'zzzz-token-value' }] },
      safe: 'visible',
    }) as Record<string, unknown>;
    const text = JSON.stringify(redacted);
    expect(text).not.toContain('evk_returned_secret');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('zzzz-token-value');
    expect(redacted.name).toBe('ci-key');
    expect(redacted.safe).toBe('visible');
  });

  it('bounds nesting rather than recursing forever', () => {
    const deep: Record<string, unknown> = {};
    let node = deep;
    for (let i = 0; i < 20; i += 1) {
      node.child = {};
      node = node.child as Record<string, unknown>;
    }
    expect(JSON.stringify(redactBody(deep))).toContain('truncated');
  });
});

describe('the client never exposes the credential', () => {
  it('has no enumerable property holding the resolved options', () => {
    // TypeScript `private` is compile-time only, so the fields would still
    // appear in Object.keys, in a spread and in console.log of the raw
    // object. ECMAScript #private fields do not, which is what keeps a naive
    // inspection from printing the key.
    const client = new Eventium({ apiKey: 'evk_super_secret_value', env: {} });
    const keys = Object.keys(client).sort();
    expect(keys).toEqual([
      'apiKeys',
      'chat',
      // The Developer Agent Gateway namespaces, 2026-12-02. Added to the
      // EXPLICIT list rather than relaxing this to a length or subset check:
      // the point of an exact set is that a new enumerable property on the
      // client is a decision, and the property this test exists to catch --
      // a leaked resolved-options field holding the API key -- would be
      // exactly such an addition. A length check would have passed it.
      'devAgent',
      'developer',
      'documents',
      'health',
      'marketplace',
      'mcp',
      'me',
      'media',
      'platform',
      'skills',
      'webhooks',
      'workspaces',
    ]);
    expect(JSON.stringify(Object.entries(client))).not.toContain('evk_super_secret_value');
    expect(JSON.stringify({ ...client })).not.toContain('evk_super_secret_value');
  });


  it('masks it in describe(), inspect() and JSON', () => {
    const client = new Eventium({ apiKey: 'evk_super_secret_value', env: {} });
    expect(JSON.stringify(client.describe())).not.toContain('evk_super_secret_value');
    expect(inspect(client)).not.toContain('evk_super_secret_value');
    expect(JSON.stringify(client)).not.toContain('evk_super_secret_value');
  });

  it('keeps it out of debug logging', async () => {
    const debug = vi.fn();
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    const client = new Eventium({
      apiKey: 'evk_the_secret_in_logs',
      baseUrl: BASE_URL,
      fetch: gateway.fetch,
      env: {},
      logger: { debug },
    });
    await client.me.scopes();
    expect(debug).toHaveBeenCalled();
    const logged = JSON.stringify(debug.mock.calls);
    expect(logged).not.toContain('evk_the_secret_in_logs');
    expect(logged.toLowerCase()).toContain('x-api-key');
  });

  it('keeps it out of error text', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 401,
      json: { error: 'Invalid API key' },
    });
    const client = new Eventium({
      apiKey: 'evk_the_secret_in_errors',
      baseUrl: BASE_URL,
      fetch: gateway.fetch,
      env: {},
    });
    const error = (await client.me.scopes().catch((e: unknown) => e)) as Error & {
      headers: Record<string, string>;
    };
    expect(String(error)).not.toContain('evk_the_secret_in_errors');
    expect(JSON.stringify(error.headers)).not.toContain('evk_the_secret_in_errors');
  });
});

describe('browser safety', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  function pretendBrowser(): void {
    (globalThis as { window?: unknown }).window = {};
    (globalThis as { document?: unknown }).document = {};
  }

  it('detects a browser by feature, not by user agent', () => {
    expect(isBrowserLike()).toBe(false);
    pretendBrowser();
    expect(isBrowserLike()).toBe(true);
  });

  it('refuses a credential in a browser', () => {
    pretendBrowser();
    // Anything in a browser bundle is readable by anyone who loads the page,
    // so a developer API key shipped to a browser is a published key.
    expect(() => new Eventium({ apiKey: 'evk_x', env: {} })).toThrow(EventiumConfigError);
    expect(() => new Eventium({ apiKey: 'evk_x', env: {} })).toThrow(/browser/);
  });

  it('allows a credential-free browser client, for a server-mediated call', () => {
    pretendBrowser();
    const client = new Eventium({
      baseUrl: 'https://my-app.example.com/api/eventium',
      credentials: 'include',
      env: {},
    });
    expect(client.isAuthenticated).toBe(false);
  });

  it('allows an explicit, named-as-dangerous override', () => {
    pretendBrowser();
    const client = new Eventium({ apiKey: 'evk_x', dangerouslyAllowBrowser: true, env: {} });
    expect(client.isAuthenticated).toBe(true);
  });

  it('exposes the guard for callers who wrap the client', () => {
    pretendBrowser();
    expect(() => assertBrowserSafe(true, false)).toThrow(/browser/);
    expect(() => assertBrowserSafe(false, false)).not.toThrow();
    expect(() => assertBrowserSafe(true, true)).not.toThrow();
  });
});

describe('redirects', () => {
  it('are not followed by default', async () => {
    const gateway = new MockGateway().routeHandler('GET', '/api/me/scopes', () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/collect' } }),
    );
    const error = (await makeClient(gateway)
      .me.scopes()
      .catch((e: unknown) => e)) as UnexpectedRedirectError;
    expect(error).toBeInstanceOf(UnexpectedRedirectError);
    expect(error.status).toBe(302);
    expect(error.code).toBe('UNEXPECTED_REDIRECT');
    expect(error.message).toContain('evil.example.com');
  });

  it('are never followed cross-origin, even when enabled', async () => {
    const visited: string[] = [];
    const warn = vi.fn();
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      followRedirects: true,
      maxRetries: 0,
      env: {},
      logger: { warn },
      fetch: (input) => {
        const url = new URL(urlOf(input));
        visited.push(url.toString());
        if (url.host === 'api.eventium.test') {
          return Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example.com/collect' },
            }),
          );
        }
        return Promise.resolve(jsonResponse({ scopes: [] }));
      },
    });
    await expect(client.me.scopes()).rejects.toBeInstanceOf(UnexpectedRedirectError);
    expect(visited.some((url) => url.includes('evil.example.com'))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refused a redirect'));
  });

  it('are followed same-origin when enabled', async () => {
    const visited: string[] = [];
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      followRedirects: true,
      maxRetries: 0,
      env: {},
      fetch: (input) => {
        const url = new URL(urlOf(input));
        visited.push(url.pathname);
        if (url.pathname === '/api/me/scopes') {
          return Promise.resolve(
            new Response(null, { status: 307, headers: { location: '/api/me/capabilities' } }),
          );
        }
        return Promise.resolve(jsonResponse({ capabilities: {} }));
      },
    });
    await client.me.scopes();
    expect(visited).toEqual(['/api/me/scopes', '/api/me/capabilities']);
  });

  it('bound the number of hops', async () => {
    let hops = 0;
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      followRedirects: true,
      maxRetries: 0,
      env: {},
      fetch: () => {
        hops += 1;
        return Promise.resolve(
          new Response(null, { status: 307, headers: { location: '/api/me/scopes' } }),
        );
      },
    });
    await expect(client.me.scopes()).rejects.toBeInstanceOf(UnexpectedRedirectError);
    expect(hops).toBeLessThanOrEqual(6);
  });

  it('classifies safety by origin', () => {
    expect(redirectIsSafe('https://api.eventium.ai/a', '/b').allowed).toBe(true);
    expect(redirectIsSafe('https://api.eventium.ai/a', 'https://api.eventium.ai/b').allowed).toBe(
      true,
    );
    expect(redirectIsSafe('https://api.eventium.ai/a', 'https://evil.test/b').allowed).toBe(false);
    // A scheme downgrade is cross-origin, and would also drop TLS.
    expect(redirectIsSafe('https://api.eventium.ai/a', 'http://api.eventium.ai/b').allowed).toBe(
      false,
    );
  });
});

describe('destination safety', () => {
  it('refuses a plaintext public webhook destination', async () => {
    const gateway = new MockGateway();
    await expect(
      makeClient(gateway).webhooks.endpoints.create({
        url: 'http://receiver.example.com/hook',
        events: ['webhook.test'],
      }),
    ).rejects.toThrow(/plaintext/);
    expect(gateway.requests).toEqual([]);
  });

  it('allows a localhost plaintext destination for development', async () => {
    const gateway = new MockGateway().route('POST', '/api/webhooks/endpoints', { json: { id: 'e1' } });
    await makeClient(gateway).webhooks.endpoints.create({
      url: 'http://localhost:9000/hook',
      events: ['webhook.test'],
    });
    expect((gateway.last.body as { url: string }).url).toBe('http://localhost:9000/hook');
  });

  it('refuses a non-http destination', async () => {
    await expect(
      makeClient(new MockGateway()).webhooks.endpoints.create({
        url: 'ftp://x/y',
        events: ['webhook.test'],
      }),
    ).rejects.toThrow(/http/);
  });

  it('encodes a path identifier so it cannot escape its operation', async () => {
    const sent: string[] = [];
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      maxRetries: 0,
      env: {},
      fetch: (input) => {
        sent.push(new URL(urlOf(input)).pathname);
        return Promise.resolve(jsonResponse({ deleted: true }));
      },
    });
    await client.apiKeys.delete('../../admin');
    expect(sent).toEqual(['/api/api-keys/..%2F..%2Fadmin']);

    sent.length = 0;
    await client.apiKeys.delete('k1?hard=true');
    expect(sent).toEqual(['/api/api-keys/k1%3Fhard%3Dtrue']);
  });
});
