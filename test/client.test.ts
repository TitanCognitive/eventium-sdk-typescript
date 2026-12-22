/** Construction, configuration resolution, credential placement. */

import { describe, expect, it } from 'vitest';

import {
  contractSnapshot,
  contractVersion,
  DEFAULT_BASE_URL,
  Eventium,
  EventiumConfigError,
  isBrowserLike,
  VERSION,
} from '../src/index.js';
import { BASE_URL, LIVE_401_BAD_KEY, MockGateway, makeClient, TEST_KEY } from './helpers.js';

describe('construction', () => {
  it('defaults to the production gateway', () => {
    expect(new Eventium({ apiKey: 'evk_x', env: {} }).baseUrl).toBe(DEFAULT_BASE_URL);
    expect(DEFAULT_BASE_URL).toBe('https://api.eventium.ai');
  });

  it('reads the api key from the environment', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    const client = new Eventium({
      baseUrl: BASE_URL,
      fetch: gateway.fetch,
      env: { EVENTIUM_API_KEY: 'evk_from_env' },
    });
    await client.me.scopes();
    expect(gateway.last.headers['x-api-key']).toBe('evk_from_env');
  });

  it('prefers an explicit key over the environment', () => {
    const client = new Eventium({
      apiKey: 'evk_explicit',
      env: { EVENTIUM_API_KEY: 'evk_from_env' },
    });
    expect(client.describe().apiKey).toContain('evk_');
    expect(JSON.stringify(client.describe())).not.toContain('evk_explicit');
  });

  it('reads the base url from the environment and strips a trailing slash', () => {
    const client = new Eventium({ env: { EVENTIUM_BASE_URL: 'https://api.eventium.test/' } });
    expect(client.baseUrl).toBe('https://api.eventium.test');
  });

  it('refuses two credentials', () => {
    expect(() => new Eventium({ apiKey: 'evk_x', bearerToken: 'jwt', env: {} })).toThrow(
      /not both/,
    );
  });

  it('treats a blank credential as absent', () => {
    expect(new Eventium({ apiKey: '   ', env: {} }).isAuthenticated).toBe(false);
  });

  it('allows no credential, for public operations', () => {
    expect(new Eventium({ env: {} }).isAuthenticated).toBe(false);
  });

  it.each(['not-a-url', 'ftp://api.eventium.ai', 'https://h/x?a=1', 'https://h/x#f'])(
    'refuses an invalid base url: %s',
    (bad) => {
      expect(() => new Eventium({ apiKey: 'evk_x', baseUrl: bad, env: {} })).toThrow(
        EventiumConfigError,
      );
    },
  );

  it('falls back to the default for a blank base url', () => {
    // `process.env.EVENTIUM_BASE_URL ?? ''` is the common way to read it, and
    // an unset variable should mean the documented default.
    expect(new Eventium({ baseUrl: '  ', env: {} }).baseUrl).toBe(DEFAULT_BASE_URL);
  });

  it('refuses a credential over plaintext http', () => {
    expect(
      () => new Eventium({ apiKey: 'evk_x', baseUrl: 'http://api.example.com', env: {} }),
    ).toThrow(/plaintext/);
  });

  it('allows plaintext http for localhost', () => {
    expect(
      new Eventium({ apiKey: 'evk_x', baseUrl: 'http://localhost:5000', env: {} }).baseUrl,
    ).toBe('http://localhost:5000');
  });

  it('allows plaintext http without a credential', () => {
    expect(new Eventium({ baseUrl: 'http://api.example.com', env: {} }).baseUrl).toBe(
      'http://api.example.com',
    );
  });

  it.each(['X-Api-Key', 'x-api-key', 'Authorization'])(
    'refuses a credential in defaultHeaders: %s',
    (header) => {
      expect(() => new Eventium({ defaultHeaders: { [header]: 'secret' }, env: {} })).toThrow(
        /defaultHeaders/,
      );
    },
  );

  it('refuses maxRetries and retry together', () => {
    expect(() => new Eventium({ maxRetries: 1, retry: { maxRetries: 2 }, env: {} })).toThrow(
      /not both/,
    );
  });

  it.each([-1, 1.5])('refuses a nonsensical maxRetries: %s', (value) => {
    expect(() => new Eventium({ maxRetries: value, env: {} })).toThrow(/maxRetries/);
  });

  it.each([0, -5, Number.NaN])('refuses a nonsensical timeout: %s', (value) => {
    expect(() => new Eventium({ timeout: value, env: {} })).toThrow(/timeout/);
  });

  it('expands a numeric timeout, keeping a longer stream budget', () => {
    // A stream may legitimately stay open for minutes; a request budget is
    // not the right ceiling for one.
    const client = new Eventium({ timeout: 5_000, env: {} });
    expect(client.describe().timeout).toEqual({ request: 5_000, stream: 300_000 });
  });

  it('is not browser-like under Node', () => {
    expect(isBrowserLike()).toBe(false);
  });

  it('exposes the contract it was built against', () => {
    expect(contractVersion()).toBe('2026-12-10.1');
    const snapshot = contractSnapshot();
    expect(snapshot.openapi.startsWith('3.')).toBe(true);
    expect(Object.keys(snapshot.paths)).toHaveLength(37);
  });

  it('exposes a version that matches package.json', async () => {
    const pkg = (await import('../package.json', { with: { type: 'json' } })).default as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

describe('credential placement', () => {
  it('sends an api key as X-Api-Key and nothing else', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    await makeClient(gateway).me.scopes();
    expect(gateway.last.headers['x-api-key']).toBe(TEST_KEY);
    expect(gateway.last.headers.authorization).toBeUndefined();
  });

  it('sends a bearer token as an Authorization header', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    const client = new Eventium({
      bearerToken: 'jwt-abc',
      baseUrl: BASE_URL,
      fetch: gateway.fetch,
      env: {},
    });
    await client.me.scopes();
    expect(gateway.last.headers.authorization).toBe('Bearer jwt-abc');
    expect(gateway.last.headers['x-api-key']).toBeUndefined();
  });

  it('sends neither header without a credential', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', { json: { status: 'ok' } });
    const client = new Eventium({ baseUrl: BASE_URL, fetch: gateway.fetch, env: {} });
    await client.health.check();
    expect(gateway.last.headers['x-api-key']).toBeUndefined();
    expect(gateway.last.headers.authorization).toBeUndefined();
  });

  it('never puts the credential in the url', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    await makeClient(gateway).me.scopes();
    expect(gateway.last.url).not.toContain('evk_');
    expect(gateway.last.query).toEqual({});
  });

  it('identifies itself in the user agent', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', { json: { status: 'ok' } });
    await makeClient(gateway).health.check();
    const agent = gateway.last.headers['user-agent'] ?? '';
    expect(agent.startsWith('eventium-js/')).toBe(true);
    expect(agent).toContain(VERSION);
    expect(agent).toContain('node');
  });

  it('sends default headers', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', { json: { status: 'ok' } });
    const client = makeClient(gateway, { defaultHeaders: { 'X-Tenant': 'acme' } });
    await client.health.check();
    expect(gateway.last.headers['x-tenant']).toBe('acme');
  });

  it('forwards a request id for correlation only when asked', async () => {
    const gateway = new MockGateway()
      .route('GET', '/api/health', { json: { status: 'ok' } })
      .route('POST', '/api/documents/ingest', { status: 202, json: { job_id: 'j1' } });
    const client = makeClient(gateway);
    await client.health.check();
    expect(gateway.last.headers['x-request-id']).toBeUndefined();
    await client.documents.ingest({ content: 'x', requestId: 'corr-9' });
    expect(gateway.last.headers['x-request-id']).toBe('corr-9');
  });
});

describe('verifyCredential', () => {
  it('is false for a genuine 401', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 401,
      json: LIVE_401_BAD_KEY,
    });
    await expect(makeClient(gateway).verifyCredential()).resolves.toBe(false);
  });

  it('is true on success', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    await expect(makeClient(gateway).verifyCredential()).resolves.toBe(true);
  });

  it('throws rather than conflating an outage with a bad key', async () => {
    // Returning false for a 503 is how a service ends up telling a user to
    // rotate a credential that was fine.
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      status: 503,
      json: { error: 'down' },
    });
    await expect(makeClient(gateway).verifyCredential()).rejects.toThrow(/down/);
  });

  it('is a config error with no credential configured', async () => {
    const gateway = new MockGateway();
    const client = new Eventium({ baseUrl: BASE_URL, fetch: gateway.fetch, env: {} });
    await expect(client.verifyCredential()).rejects.toThrow(EventiumConfigError);
  });
});
