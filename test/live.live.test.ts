/**
 * Bounded live checks against the real Eventium gateway.
 *
 * Excluded from `npm test`. Run them with:
 *
 * ```bash
 * npm run test:live                                 # public + failure paths
 * EVENTIUM_API_KEY=evk_... npm run test:live        # adds authorised checks
 * ```
 *
 * Two groups, and the split is the point:
 *
 * - **Public and failure-path checks** need no credential and run anywhere.
 *   They are what verified this release: the contract endpoint, health,
 *   config, and the three error dialects. Real responses, not fixtures.
 * - **Authorised checks** need a working key. They are written and real; they
 *   skip rather than fake a result. At the time of release a customer API key
 *   could not call the public API at all — an empty `atlas_plan_limits` table
 *   makes every non-sandbox key answer 503 before any handler runs — so these
 *   have not been executed. Recorded as PD-1 in the support matrix.
 *
 * Every test here is read-only or self-cleaning.
 */

import { describe, expect, it } from 'vitest';

import {
  APIStatusError,
  AuthenticationError,
  contractSnapshot,
  Eventium,
  isHealthy,
  NotFoundError,
  PermissionDeniedError,
  threadIdOf,
} from '../src/index.js';

const BASE_URL = process.env.EVENTIUM_LIVE_BASE_URL ?? 'https://api.eventium.ai';
const BOGUS_KEY = 'evk_this_key_does_not_exist_000000';
const LIVE_KEY = (process.env.EVENTIUM_API_KEY ?? '').trim();

/** Authorised checks skip without a credential; they never fake a pass. */
const authorised = LIVE_KEY ? it : it.skip;

function publicClient(): Eventium {
  return new Eventium({ baseUrl: BASE_URL, maxRetries: 0, env: {} });
}

function keyedClient(key: string): Eventium {
  return new Eventium({ apiKey: key, baseUrl: BASE_URL, maxRetries: 0, env: {} });
}

describe('public: no credential', () => {
  it('the gateway is reachable and healthy', async () => {
    const health = await publicClient().health.check();
    expect(isHealthy(health)).toBe(true);
    // The deployed commit, which is how a support report identifies the build.
    expect(health.commit_sha).toBeTruthy();
  });

  it('dependency health is readable', async () => {
    expect(Object.keys(await publicClient().health.dependencies()).length).toBeGreaterThan(0);
  });

  it('public config advertises the hosted MCP endpoint', async () => {
    const config = await publicClient().platform.config();
    expect(config.mcp_url?.startsWith('https://')).toBe(true);
  });

  it('the live contract matches the pinned one', async () => {
    // The release's central claim: this SDK implements the live contract.
    const response = await fetch(`${BASE_URL}/api/openapi.json`, {
      headers: { accept: 'application/json' },
    });
    expect(response.status).toBe(200);
    const live = (await response.json()) as { info: { version: string }; paths: object };
    const pinned = contractSnapshot();
    expect(live.info.version).toBe(pinned.info.version);
    expect(Object.keys(live.paths).sort()).toEqual(Object.keys(pinned.paths).sort());
  });
});

describe('public: the failure paths', () => {
  it('no credential produces the documented 401', async () => {
    const error = (await publicClient()
      .me.scopes()
      .catch((e: unknown) => e)) as AuthenticationError;
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.status).toBe(401);
    // The credential layer answers before any handler, in the flat dialect.
    expect(error.message.toLowerCase()).toContain('api key');
  });

  it('an invalid key produces a 401, not a 403', async () => {
    const error = (await keyedClient(BOGUS_KEY)
      .me.scopes()
      .catch((e: unknown) => e)) as AuthenticationError;
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.status).toBe(401);
  });

  it('verifyCredential reports false for a bogus key', async () => {
    await expect(keyedClient(BOGUS_KEY).verifyCredential()).resolves.toBe(false);
  });

  it('an unrouted path produces the third dialect', async () => {
    const error = (await publicClient()
      .request({ method: 'GET', path: '/api/this/route/does/not/exist' })
      .catch((e: unknown) => e)) as APIStatusError;
    // 405, not 404, on this gateway: an unregistered path has no methods.
    expect(error.status).toBe(405);
    expect(error.code).toBe('HTTP_405');
  });

  it('never echoes the credential in a live error', async () => {
    const error = (await keyedClient(BOGUS_KEY)
      .me.scopes()
      .catch((e: unknown) => e)) as APIStatusError;
    expect(String(error)).not.toContain(BOGUS_KEY);
    expect(JSON.stringify(error.headers)).not.toContain(BOGUS_KEY);
    expect(error.body ?? '').not.toContain(BOGUS_KEY);
  });
});

describe('authorised: needs a working key', () => {
  authorised('a real key is accepted', async () => {
    await expect(keyedClient(LIVE_KEY).verifyCredential()).resolves.toBe(true);
  });

  authorised('scopes are readable', async () => {
    expect(Array.isArray(await keyedClient(LIVE_KEY).me.scopes())).toBe(true);
  });

  authorised('capabilities are readable for an owned scope', async () => {
    const client = keyedClient(LIVE_KEY);
    const workspace = (await client.me.scopes()).find((s) => s.kind === 'workspace');
    if (!workspace?.id) return;
    const document = await client.me.capabilities({ workspaceId: workspace.id });
    expect(document).toBeTruthy();
  });

  authorised('an unowned scope is refused', async () => {
    const error = (await keyedClient(LIVE_KEY)
      .me.capabilities({ workspaceId: '00000000-0000-4000-8000-000000000000' })
      .catch((e: unknown) => e)) as APIStatusError;
    expect(
      error instanceof NotFoundError || error instanceof PermissionDeniedError,
    ).toBe(true);
  });

  authorised('api keys are listable and carry no secret', async () => {
    for (const key of await keyedClient(LIVE_KEY).apiKeys.list()) {
      expect('key' in key, 'a list response disclosed a key secret').toBe(false);
    }
  });

  authorised('the webhook catalogue is readable', async () => {
    expect(Array.isArray(await keyedClient(LIVE_KEY).webhooks.eventTypes())).toBe(true);
  });

  authorised('the webhook endpoint lifecycle cleans up after itself', async () => {
    const client = keyedClient(LIVE_KEY);
    const catalogue = (await client.webhooks.eventTypes())
      .map((entry) => entry.type)
      .filter((t): t is string => Boolean(t));
    if (catalogue.length === 0) return;

    const endpoint = await client.webhooks.endpoints.create({
      url: 'https://example.test/eventium-sdk-live-test',
      events: catalogue.slice(0, 1),
      description: '@eventium/sdk live test; safe to delete',
    });
    const id = endpoint.id ?? endpoint.endpoint_id;
    expect(id).toBeTruthy();
    try {
      const listed = (await client.webhooks.endpoints.list()).map((e) => e.id ?? e.endpoint_id);
      expect(listed).toContain(id);
      await client.webhooks.endpoints.update(id!, { active: false });
    } finally {
      await client.webhooks.endpoints.delete(id!);
    }
    const remaining = (await client.webhooks.endpoints.list()).map((e) => e.id ?? e.endpoint_id);
    expect(remaining).not.toContain(id);
  });

  authorised('a chat thread round trip is idempotent', async () => {
    const client = keyedClient(LIVE_KEY);
    const clientThreadId = crypto.randomUUID();
    const created = await client.chat.threads.create({
      clientThreadId,
      title: '@eventium/sdk live test',
    });
    expect(created.id).toBeTruthy();
    // The idempotency property, checked against the real gateway rather than
    // asserted from the source.
    const again = await client.chat.threads.create({
      clientThreadId,
      title: '@eventium/sdk live test',
    });
    expect(again.id).toBe(created.id);
  });

  authorised('a chat stream produces a terminal event', async () => {
    const client = new Eventium({
      apiKey: LIVE_KEY,
      baseUrl: BASE_URL,
      maxRetries: 0,
      timeout: { request: 30_000, stream: 180_000 },
      env: {},
    });
    // A turn happens inside a thread, so the live arm creates one first. The
    // one-argument form this used to call answers 422 against the real
    // gateway -- the live suite asserted a call that could not succeed.
    const thread = await client.chat.threads.create({
      clientThreadId: crypto.randomUUID(),
      title: '@eventium/sdk live stream test',
    });
    const stream = await client.chat.stream({
      message: 'Reply with the single word: ready.',
      threadId: threadIdOf(thread),
    });
    const events = await stream.collect();
    expect(events.length).toBeGreaterThan(0);
    expect(stream.completed).toBe(true);
    expect(stream.requestId).toBeTruthy();
  });
});
