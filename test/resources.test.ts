/**
 * Request serialisation and response parsing, one test per operation.
 *
 * Assertions are on the wire: the method, the path, the query and the exact
 * JSON body sent. A method that reads a response correctly but sends the wrong
 * body is the failure a round-trip test through a hand-written mock misses.
 *
 * The bodies asserted here are deliberately identical to the ones
 * `sdk/python/tests/test_resources.py` asserts, so the two SDKs cannot drift
 * into sending different requests for the same call.
 */

import { describe, expect, it } from 'vitest';

import { allowsCapability, isHealthy, PermissionDeniedError } from '../src/index.js';
import {
  canonicalError,
  jsonResponse,
  makeClient,
  MockGateway,
  PROJECT,
  THREAD,
  THREAD_CLIENT_ID,
  UUID_RE,
  WORKSPACE,
} from './helpers.js';

describe('health and platform', () => {
  it('checks health', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', {
      json: { status: 'ok', commit_sha: 'abc123' },
    });
    const health = await makeClient(gateway).health.check();
    expect([gateway.last.method, gateway.last.path]).toEqual(['GET', '/api/health']);
    expect(isHealthy(health)).toBe(true);
    expect(health.commit_sha).toBe('abc123');
  });

  it.each([
    [{ status: 'ok' }, true],
    [{ status: 'healthy' }, true],
    [{ ok: true }, true],
    [{ status: 'degraded' }, false],
    [{ ok: false }, false],
    [{}, false],
  ])('reads both health shapes and nothing else: %j', async (payload, expected) => {
    const gateway = new MockGateway().route('GET', '/api/health', { json: payload });
    expect(isHealthy(await makeClient(gateway).health.check())).toBe(expected);
  });

  it('reads dependency health', async () => {
    const gateway = new MockGateway().route('GET', '/api/health/deps', {
      json: { supabase: 'ok', atlas: 'degraded' },
    });
    const deps = await makeClient(gateway).health.dependencies();
    expect(deps.atlas).toBe('degraded');
  });

  it('reads public config', async () => {
    const gateway = new MockGateway().route('GET', '/api/public-config', {
      json: { mcp_url: 'https://mcp.eventium.ai/mcp', feature_flags: { mcp_enabled: true } },
    });
    const config = await makeClient(gateway).platform.config();
    expect(config.mcp_url).toBe('https://mcp.eventium.ai/mcp');

    // BOTH HALVES, because either alone is satisfied by a mistake.
    //
    // The typed `feature_flags` accessor was removed before first publication:
    // eight of nine advertised flags appear in zero server conditionals, and a
    // typed accessor makes every key an unremovable contract. The DATA is still
    // reachable -- `EventiumObject` declares `[key: string]: unknown` -- so
    // removing the type must not remove the value.
    //
    // (1) the value is still there, via the index signature and a cast
    const flags = config.feature_flags as Record<string, unknown> | undefined;
    expect(flags?.mcp_enabled).toBe(true);

    // (2) and it is NOT typed, which a runtime assertion cannot express.
    //
    //     WHAT THIS CATCHES, AND WHAT IT DOES NOT -- measured, both directions:
    //       feature_flags: Record<string, unknown>    CAUGHT
    //                                                 TS2578 unused @ts-expect-error
    //       feature_flags?: Record<string, unknown>   *** NOT CAUGHT ***
    //
    //     The optional form keeps the directive USED, because `.mcp_enabled` on
    //     a possibly-undefined value is still an error -- so the directive has
    //     something to suppress and tsc reports nothing.
    //
    //     That is the weaker half and it matters: `?` is exactly the form that
    //     was removed, so this pin does NOT catch a straight reversion. It is
    //     kept because it catches the stronger restoration and costs nothing,
    //     and the limit is written here rather than discovered by someone
    //     trusting it. A claimed guard with an unstated blind spot is worse
    //     than no guard.
    // @ts-expect-error feature_flags is deliberately untyped; read it off `raw`
    expect(config.feature_flags.mcp_enabled).toBe(true);
  });
});

describe('identity', () => {
  it('lists scopes', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', {
      json: {
        scopes: [
          { id: WORKSPACE, kind: 'workspace', name: 'Orion Test' },
          { id: PROJECT, kind: 'project', name: 'Helios' },
        ],
      },
    });
    const scopes = await makeClient(gateway).me.scopes();
    expect(scopes).toHaveLength(2);
    expect(scopes.map((s) => s.kind)).toEqual(['workspace', 'project']);
  });

  it('accepts an items key for scopes', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { items: [{ id: 's1' }] } });
    expect(await makeClient(gateway).me.scopes()).toHaveLength(1);
  });

  it('reads capabilities without a workspace', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/capabilities', {
      json: { schema_version: 'capability.v1', capabilities: { apex_workspace: true } },
    });
    const caps = await makeClient(gateway).me.capabilities();
    expect(gateway.last.query).toEqual({});
    expect(allowsCapability(caps, 'apex_workspace')).toBe(true);
    expect(allowsCapability(caps, 'runtime_admin')).toBe(false);
  });

  it('reads capabilities for one workspace', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/capabilities', { json: { capabilities: {} } });
    await makeClient(gateway).me.capabilities({ workspaceId: WORKSPACE });
    expect(gateway.last.query).toEqual({ workspace_id: WORKSPACE });
  });

  it('understands the object form of a capability', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/capabilities', {
      json: { capabilities: { chat: { granted: false }, forge: { granted: true } } },
    });
    const caps = await makeClient(gateway).me.capabilities();
    expect(allowsCapability(caps, 'chat')).toBe(false);
    expect(allowsCapability(caps, 'forge')).toBe(true);
  });
});

describe('api keys', () => {
  // SDK-DEFECT-01. The contract declares this response as {"keys": [...]},
  // and this fixture previously said {"items": [...]} -- a shape the
  // operation does not return. The test passed, the SDK returned [] against
  // the real gateway, and the fixture was the thing hiding it. Fixtures for
  // a documented response now use the documented key.
  it('lists metadata with no secret', async () => {
    const gateway = new MockGateway().route('GET', '/api/api-keys', {
      json: {
        keys: [
          { id: 'k1', name: 'ci', active: true, scopes: ['chat:read'] },
          { id: 'k2', name: 'prod', active: false, scopes: [] },
        ],
      },
    });
    const keys = await makeClient(gateway).apiKeys.list();
    // The length is the assertion that fails on the defect: the old code read
    // no collection at all and returned an empty array, not a wrong one.
    expect(keys).toHaveLength(2);
    expect(keys.map((k) => k.id)).toEqual(['k1', 'k2']);
    expect(keys[0]?.name).toBe('ci');
    expect(keys[0]?.scopes).toEqual(['chat:read']);
    expect('key' in (keys[0] ?? {})).toBe(false);
  });

  it('still accepts the generic collection key', async () => {
    // Appending 'keys' must not cost us tolerance of a gateway that answers
    // with the generic shape instead.
    const gateway = new MockGateway().route('GET', '/api/api-keys', {
      json: { items: [{ id: 'k1', name: 'ci' }] },
    });
    const keys = await makeClient(gateway).apiKeys.list();
    expect(keys.map((k) => k.id)).toEqual(['k1']);
  });

  it('reports no keys as an empty array', async () => {
    const gateway = new MockGateway().route('GET', '/api/api-keys', { json: { keys: [] } });
    expect(await makeClient(gateway).apiKeys.list()).toEqual([]);
  });

  it('creates a key', async () => {
    const gateway = new MockGateway().route('POST', '/api/api-keys', {
      json: { id: 'k2', name: 'ci', key: 'evk_new' },
    });
    const created = await makeClient(gateway).apiKeys.create({
      name: 'ci',
      scopes: ['chat:read', 'chat:write'],
    });
    expect(gateway.last.body).toEqual({ name: 'ci', scopes: ['chat:read', 'chat:write'] });
    expect(created.key).toBe('evk_new');
  });

  it('omits scopes when none are given', async () => {
    const gateway = new MockGateway().route('POST', '/api/api-keys', { json: { key: 'evk_new' } });
    await makeClient(gateway).apiKeys.create({ name: 'ci' });
    expect(gateway.last.body).toEqual({ name: 'ci' });
  });

  it('rejects an empty name and a string where scopes belong', async () => {
    const client = makeClient(new MockGateway());
    await expect(client.apiKeys.create({ name: '  ' })).rejects.toThrow(/name/);
    await expect(
      client.apiKeys.create({ name: 'ci', scopes: 'chat:read' as unknown as string[] }),
    ).rejects.toThrow(/array of strings/);
  });

  it('deletes a key', async () => {
    const gateway = new MockGateway().route('DELETE', '/api/api-keys/k1', {
      json: { deleted: true },
      contractPath: '/api/api-keys/{key_id}',
    });
    await makeClient(gateway).apiKeys.delete('k1');
    expect([gateway.last.method, gateway.last.path]).toEqual(['DELETE', '/api/api-keys/k1']);
  });

  it('rejects an empty key id', async () => {
    await expect(makeClient(new MockGateway()).apiKeys.delete('')).rejects.toThrow(/key_id/);
  });
});

describe('webhooks', () => {
  it('lists event types, including a plain string catalogue', async () => {
    const objects = new MockGateway().route('GET', '/api/webhooks/events', {
      json: { events: [{ type: 'chat.completed', description: 'a turn finished' }] },
    });
    expect((await makeClient(objects).webhooks.eventTypes())[0]?.type).toBe('chat.completed');

    const strings = new MockGateway().route('GET', '/api/webhooks/events', {
      json: { events: ['chat.completed'] },
    });
    expect((await makeClient(strings).webhooks.eventTypes())[0]?.type).toBe('chat.completed');
  });

  it('lists endpoints', async () => {
    const gateway = new MockGateway().route('GET', '/api/webhooks/endpoints', {
      json: {
        endpoints: [
          { id: 'e1', url: 'https://r.example.com/h', events: ['chat.completed'], active: true },
        ],
      },
    });
    const endpoints = await makeClient(gateway).webhooks.endpoints.list();
    expect(endpoints[0]?.url).toBe('https://r.example.com/h');
  });

  it('creates an endpoint', async () => {
    const gateway = new MockGateway().route('POST', '/api/webhooks/endpoints', { json: { id: 'e1' } });
    await makeClient(gateway).webhooks.endpoints.create({
      url: 'https://r.example.com/h',
      events: ['chat.completed'],
      description: 'prod',
    });
    expect(gateway.last.body).toEqual({
      url: 'https://r.example.com/h',
      events: ['chat.completed'],
      description: 'prod',
    });
  });

  it('requires at least one event', async () => {
    await expect(
      makeClient(new MockGateway()).webhooks.endpoints.create({
        url: 'https://r.example.com/h',
        events: [],
      }),
    ).rejects.toThrow(/at least one event/);
  });

  it('updates an endpoint and refuses an empty patch', async () => {
    const gateway = new MockGateway().route('PATCH', '/api/webhooks/endpoints/e1', {
      json: { id: 'e1', active: false },
      contractPath: '/api/webhooks/endpoints/{endpoint_id}',
    });
    const client = makeClient(gateway);
    await client.webhooks.endpoints.update('e1', { active: false });
    expect(gateway.last.method).toBe('PATCH');
    expect(gateway.last.body).toEqual({ active: false });
    await expect(client.webhooks.endpoints.update('e1')).rejects.toThrow(/at least one/);
  });

  it('deletes softly by default and hard on request', async () => {
    const gateway = new MockGateway().route('DELETE', '/api/webhooks/endpoints/e1', {
      json: { deleted: true },
      contractPath: '/api/webhooks/endpoints/{endpoint_id}',
    });
    const client = makeClient(gateway);
    await client.webhooks.endpoints.delete('e1');
    expect(gateway.last.query).toEqual({});
    await client.webhooks.endpoints.delete('e1', { hard: true });
    expect(gateway.last.query).toEqual({ hard: 'true' });
  });

  it('lists deliveries with and without a limit', async () => {
    const gateway = new MockGateway().route('GET', '/api/webhooks/deliveries', {
      json: { deliveries: [{ id: 'd1', status: 'delivered', response_status: 200 }] },
    });
    const client = makeClient(gateway);
    const deliveries = await client.webhooks.deliveries({ limit: 5 });
    expect(gateway.last.query).toEqual({ limit: '5' });
    expect(deliveries[0]?.response_status).toBe(200);
    await client.webhooks.deliveries();
    expect(gateway.last.query).toEqual({});
    await expect(client.webhooks.deliveries({ limit: 0 })).rejects.toThrow(/limit/);
  });

  it('sends a test delivery', async () => {
    const gateway = new MockGateway().route('POST', '/api/webhooks/test', { json: { queued: true } });
    const client = makeClient(gateway);
    const result = await client.webhooks.sendTest({ data: { hello: 'world' } });
    expect(gateway.last.body).toEqual({ event_type: 'webhook.test', data: { hello: 'world' } });
    expect(result.queued).toBe(true);
    await client.webhooks.sendTest({ eventType: 'chat.completed', endpointId: 'e1' });
    expect(gateway.last.body).toEqual({ event_type: 'chat.completed', endpoint_id: 'e1' });
  });
});

describe('chat threads', () => {
  it('lists threads', async () => {
    const gateway = new MockGateway().route('GET', '/api/chat/threads', {
      json: { schema_version: '1.0', items: [{ id: THREAD, title: 'First', mode: 'single' }] },
    });
    const threads = await makeClient(gateway).chat.threads.list();
    expect(threads[0]?.title).toBe('First');
  });

  it('pins the schema version and mints a client thread id', async () => {
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD } },
    });
    const client = makeClient(gateway);
    await client.chat.threads.create({ clientThreadId: THREAD_CLIENT_ID, title: 'Hello' });
    expect(gateway.last.body).toEqual({
      schema_version: '1.0',
      client_thread_id: THREAD_CLIENT_ID,
      mode: 'single',
      title: 'Hello',
    });

    await client.chat.threads.create();
    const minted = (gateway.last.body as { client_thread_id: string }).client_thread_id;
    expect(minted).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('scopes a thread to a project', async () => {
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD } },
    });
    await makeClient(gateway).chat.threads.create({
      mode: 'multi',
      clientThreadId: THREAD_CLIENT_ID,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
    });
    const body = gateway.last.body as Record<string, unknown>;
    expect(body.mode).toBe('multi');
    expect(body.workspace_id).toBe(WORKSPACE);
    expect(body.project_id).toBe(PROJECT);
  });

  it('rejects an unknown mode and a non-uuid client thread id', async () => {
    const client = makeClient(new MockGateway());
    await expect(
      client.chat.threads.create({ mode: 'duplex' as unknown as 'single' }),
    ).rejects.toThrow(/mode/);
    await expect(client.chat.threads.create({ clientThreadId: 'thread-1' })).rejects.toThrow(
      /clientThreadId/,
    );
  });

  it('sends an identical body when the same client thread id is reused', async () => {
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD } },
    });
    const client = makeClient(gateway);
    await client.chat.threads.create({ clientThreadId: THREAD_CLIENT_ID });
    const first = gateway.last.body;
    await client.chat.threads.create({ clientThreadId: THREAD_CLIENT_ID });
    expect(gateway.last.body).toEqual(first);
  });
});

describe('mcp, skills and marketplace', () => {
  it('lists, installs and invokes mcp tools', async () => {
    const gateway = new MockGateway()
      .route('GET', '/api/mcp/tools', { json: { tools: [{ name: 'atlas.recall', installed: true }] } })
      .route('POST', '/api/mcp/tools/install', { json: { installed: true } })
      .route('POST', '/api/mcp/tools/invoke', { json: { result: { ok: true } } });
    const client = makeClient(gateway);

    expect((await client.mcp.tools.list())[0]?.name).toBe('atlas.recall');

    await client.mcp.tools.install({ tool: 'atlas.recall', scope: 'workspace' });
    expect(gateway.last.body).toEqual({ tool: 'atlas.recall', scope: 'workspace' });

    const result = await client.mcp.tools.invoke({
      tool: 'atlas.recall',
      arguments: { q: 'helios' },
    });
    expect(gateway.last.body).toEqual({ tool: 'atlas.recall', arguments: { q: 'helios' } });
    expect((result.result as { ok: boolean }).ok).toBe(true);

    await expect(client.mcp.tools.invoke({ tool: '' })).rejects.toThrow(/tool/);
  });

  it('returns the skills open object unchanged, and installs a skill', async () => {
    const gateway = new MockGateway()
      .route('GET', '/api/skills', { json: { skills: [], meta: { count: 0 } } })
      .route('POST', '/api/skills/install', { json: { installed: true } });
    const client = makeClient(gateway);
    expect(await client.skills.list()).toEqual({ skills: [], meta: { count: 0 } });
    await client.skills.install({ skill: 'summarise', scope: 'project' });
    expect(gateway.last.body).toEqual({ skill: 'summarise', scope: 'project' });
  });

  it('lists, creates and installs marketplace listings', async () => {
    const gateway = new MockGateway()
      .route('GET', '/api/marketplace/listings', {
        json: { listings: [{ id: 'l1', name: 'Researcher', version: '1.2.0' }] },
      })
      .route('POST', '/api/marketplace/listings', { status: 201, json: { id: 'l1' } })
      .route('POST', '/api/marketplace/listings/l1/install', {
        json: { installed: true },
        contractPath: '/api/marketplace/listings/{listing_id}/install',
      });
    const client = makeClient(gateway);

    expect((await client.marketplace.listListings())[0]?.version).toBe('1.2.0');

    await client.marketplace.createListing({ name: 'Researcher', version: '1.0.0' });
    expect(gateway.last.body).toEqual({ name: 'Researcher', version: '1.0.0' });
    await expect(client.marketplace.createListing({})).rejects.toThrow(/listing/);

    await client.marketplace.install('l1', { options: { scope: 'workspace' } });
    expect(gateway.last.path).toBe('/api/marketplace/listings/l1/install');
    expect(gateway.last.body).toEqual({ scope: 'workspace' });
  });

  it('surfaces the commercial gate as a permission error with its code', async () => {
    const gateway = new MockGateway().route('POST', '/api/marketplace/listings/l1/install', {
      status: 403,
      json: canonicalError('SUBSCRIPTION_REQUIRED', 'a subscription is required'),
      contractPath: '/api/marketplace/listings/{listing_id}/install',
    });
    const error = (await makeClient(gateway)
      .marketplace.install('l1')
      .catch((e: unknown) => e)) as PermissionDeniedError;
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.code).toBe('SUBSCRIPTION_REQUIRED');
  });
});

describe('documents, media and workspaces', () => {
  it('ingests content or a url, and requires exactly one', async () => {
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', {
      status: 202,
      json: { job_id: 'j1', status: 'queued' },
    });
    const client = makeClient(gateway);

    const receipt = await client.documents.ingest({
      content: 'Helios launches in March',
      title: 'Helios',
    });
    expect(gateway.last.body).toEqual({ content: 'Helios launches in March', title: 'Helios' });
    expect(receipt.job_id).toBe('j1');

    await client.documents.ingest({ url: 'https://example.com/a.pdf', projectId: PROJECT });
    expect(gateway.last.body).toEqual({
      url: 'https://example.com/a.pdf',
      project_id: PROJECT,
    });

    await expect(
      client.documents.ingest({} as unknown as { content: string }),
    ).rejects.toThrow(/exactly one/);
    await expect(
      client.documents.ingest({ content: 'a', url: 'https://x' } as unknown as { content: string }),
    ).rejects.toThrow(/exactly one/);
  });

  it('initiates a media upload, minting an idempotency key or taking the caller one', async () => {
    // INVERTED 2026-12-11. This test previously asserted
    //   expect(gateway.last.headers['idempotency-key']).toBeUndefined();
    // on the call that passes no key. That encoded the DEFECT as the
    // expectation: the contract marks `Idempotency-Key` REQUIRED on this
    // operation, and production answers 422 VALIDATION_FAILED with
    // details.field = "Idempotency-Key" when it is absent. So the assertion
    // would have FAILED the fix and PASSED the bug -- and because it was
    // green, it read as deliberate coverage of a decision rather than as the
    // hole it was.
    //
    // The absence-shaped assertion is the tell. If the behaviour it pins
    // turned out to be wrong, the test would have to be DELETED rather than
    // changed, which is the signature of a test encoding a choice instead of
    // a requirement.
    const gateway = new MockGateway().route('POST', '/api/media/uploads/init', {
      json: { upload_id: 'u1' },
    });
    const client = makeClient(gateway);
    const result = await client.media.initUpload({
      filename: 'a.png',
      content_type: 'image/png',
    });
    expect(gateway.last.body).toEqual({ filename: 'a.png', content_type: 'image/png' });
    expect(result.upload_id).toBe('u1');
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);

    await client.media.initUpload({ filename: 'a.png' }, { idempotencyKey: 'abc-123' });
    expect(gateway.last.headers['idempotency-key']).toBe('abc-123');
  });

  it('selects an agent and a memory, and refuses an empty body', async () => {
    const gateway = new MockGateway()
      .route('POST', `/api/workspaces/${WORKSPACE}/agent-selection`, {
        json: { selected: true },
        contractPath: '/api/workspaces/{workspace_id}/agent-selection',
      })
      .route('POST', `/api/workspaces/${WORKSPACE}/memory-selection`, {
        json: { selected: true },
        contractPath: '/api/workspaces/{workspace_id}/memory-selection',
      });
    const client = makeClient(gateway);

    await client.workspaces.selectAgent(WORKSPACE, { agent_id: 'a1' });
    expect(gateway.last.path).toBe(`/api/workspaces/${WORKSPACE}/agent-selection`);
    expect(gateway.last.body).toEqual({ agent_id: 'a1' });

    await client.workspaces.selectMemory(WORKSPACE, { bank_id: 'b1' });
    expect(gateway.last.body).toEqual({ bank_id: 'b1' });

    await expect(client.workspaces.selectAgent(WORKSPACE, {})).rejects.toThrow(/selection/);
  });
});

describe('forward compatibility', () => {
  it('preserves unknown response fields', async () => {
    const gateway = new MockGateway().route('GET', '/api/chat/threads', {
      json: {
        threads: [{ id: 't1', a_field_from_a_future_release: { nested: 1 } }],
        page_meta: { total: 1 },
      },
    });
    const threads = await makeClient(gateway).chat.threads.list();
    expect(threads[0]?.a_field_from_a_future_release).toEqual({ nested: 1 });
  });

  it('lets a caller send a field the SDK does not name', async () => {
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', {
      status: 202,
      json: { job_id: 'j1' },
    });
    await makeClient(gateway).documents.ingest({ content: 'x', extra: { future_option: true } });
    expect((gateway.last.body as { future_option: boolean }).future_option).toBe(true);
  });

  it('returns an empty array rather than throwing on an unrecognised page shape', async () => {
    const gateway = new MockGateway().routeHandler('GET', '/api/chat/threads', () =>
      jsonResponse({ meta: { total: 0 } }),
    );
    expect(await makeClient(gateway).chat.threads.list()).toEqual([]);
  });
});
