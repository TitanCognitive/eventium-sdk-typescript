/**
 * Every published example is executed here, not merely displayed.
 *
 * An example that has never run is a liability: an earlier snippet that
 * used to be published on `developer.eventium.ai/webhooks/` named a package, a
 * client class and a helper that existed in no repository and on no index, so
 * nobody who followed it could succeed. These tests exist so that cannot
 * happen to this SDK's examples.
 *
 * Each example exports `run(client)`. The gateway they run against is the
 * contract-checked mock, so a path or a body the contract does not describe
 * fails here.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Eventium, ServerError, ServiceUnavailableError, StreamError } from '../src/index.js';
import * as browserProxy from '../docs/examples/browserProxy.js';
import * as errorHandling from '../docs/examples/errorHandling.js';
import * as quickstart from '../docs/examples/quickstart.js';
import * as streamingChat from '../docs/examples/streamingChat.js';
import * as webhooks from '../docs/examples/webhooks.js';
import {
  BASE_URL,
  canonicalError,
  chatEvent,
  HAPPY_STREAM,
  jsonResponse,
  MockGateway,
  ndjsonResponse,
  CLIENT_REQUEST_ID,
  TEST_KEY,
  THREAD,
  WORKSPACE,
} from './helpers.js';

const EXAMPLES_DIR = fileURLToPath(new URL('../docs/examples/', import.meta.url));

/** A mock wired for every operation the examples touch. */
function fullGateway(): MockGateway {
  return new MockGateway()
    .route('GET', '/api/health', { json: { status: 'ok', commit_sha: 'deadbee' } })
    .route('GET', '/api/health/deps', { json: { supabase: 'ok' } })
    .route('GET', '/api/public-config', {
      json: { mcp_url: 'https://mcp.eventium.ai/mcp', feature_flags: {} },
    })
    .route('GET', '/api/me/scopes', {
      json: {
        scopes: [
          { id: WORKSPACE, kind: 'workspace', name: 'Orion Test' },
          { id: 'p1', kind: 'project', name: 'Helios' },
        ],
      },
    })
    .route('GET', '/api/me/capabilities', {
      json: {
        schema_version: 'capability.v1',
        capabilities: { apex_workspace: true, chat: true, runtime_admin: false },
      },
    })
    .route('GET', '/api/webhooks/events', {
      json: { events: [{ type: 'chat.completed' }, { type: 'webhook.test' }] },
    })
    .route('POST', '/api/webhooks/endpoints', {
      json: {
        id: 'wh1',
        url: 'https://example.test/eventium-hook',
        events: ['chat.completed', 'webhook.test'],
        active: true,
      },
    })
    .route('POST', '/api/webhooks/test', { json: { queued: true } })
    .route('GET', '/api/webhooks/deliveries', {
      json: {
        deliveries: [
          {
            id: 'd1',
            endpoint_id: 'wh1',
            event_type: 'webhook.test',
            status: 'delivered',
            response_status: 200,
          },
        ],
      },
    })
    .route('PATCH', '/api/webhooks/endpoints/wh1', {
      json: { id: 'wh1', active: false },
      contractPath: '/api/webhooks/endpoints/{endpoint_id}',
    })
    .route('DELETE', '/api/webhooks/endpoints/wh1', {
      json: { deleted: true },
      contractPath: '/api/webhooks/endpoints/{endpoint_id}',
    })
    .route('POST', '/api/documents/ingest', { status: 202, json: { job_id: 'j1' } })
    .route('POST', '/api/media/uploads/init', { json: { upload_id: 'u1' } })
    .route('GET', '/api/chat/threads', { json: { schema_version: '1.0', items: [] } })
    .routeHandler('POST', '/api/chat/threads', (request) =>
      jsonResponse(
        {
          // THE REAL ENVELOPE, read out of the gateway handler rather than
          // invented: the 201 is `{ schema_version, thread }`, and the
          // published contract declares no schema for it at all -- only the
          // description "ThreadV1" -- so the contract cannot tell you this.
          //
          // This fixture has now been wrong twice, each time in a way that
          // certified a defect. It first answered `t-<8 chars>`, a shape no
          // real response has. Corrected to a flat UUID, it still hid the
          // envelope, so `create()` returning the raw body looked fine here
          // while handing callers a thread whose id was undefined -- which is
          // what java and kotlin shipped. A fixture invented rather than
          // observed certifies a flow that cannot happen.
          schema_version: '1.0',
          thread: {
            id: (request.body as { client_thread_id: string }).client_thread_id,
            client_thread_id: (request.body as { client_thread_id: string }).client_thread_id,
            mode: 'single',
            title: 'example',
          },
        },
        201,
      ),
    )
    .routeHandler('POST', '/api/chat/stream', () => ndjsonResponse(HAPPY_STREAM));
}

function exampleClient(gateway: MockGateway): Eventium {
  return new Eventium({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetch: gateway.fetch,
    maxRetries: 0,
    env: {},
  });
}

beforeEach(() => {
  // The examples log; silence it so a failure is readable.
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

describe('the example set', () => {
  it('is fully covered by tests in this file', () => {
    // If an example is added without a test, this fails rather than letting an
    // unexecuted example ship.
    const covered = [
      'browserProxy.ts',
      'errorHandling.ts',
      'quickstart.ts',
      'streamingChat.ts',
      'webhooks.ts',
    ];
    expect(readdirSync(EXAMPLES_DIR).filter((n) => n.endsWith('.ts')).sort()).toEqual(covered);
  });

  it('every example exports run() and main()', () => {
    for (const mod of [quickstart, streamingChat, errorHandling, webhooks, browserProxy]) {
      expect(typeof mod.run).toBe('function');
      expect(typeof mod.main).toBe('function');
    }
  });

  it('every example imports the package by its published name', () => {
    // An example importing '../src/index.js' would compile here and be
    // uncopyable by a reader.
    for (const name of readdirSync(EXAMPLES_DIR).filter((n) => n.endsWith('.ts'))) {
      const source = readFileSync(`${EXAMPLES_DIR}${name}`, 'utf8');
      expect(source, name).toContain("from '@eventium/sdk'");
      expect(source, name).not.toContain('../src');
    }
  });
});

describe('quickstart', () => {
  it('runs with a credential', async () => {
    const gateway = fullGateway();
    await expect(quickstart.run(exampleClient(gateway))).resolves.toEqual({
      healthy: true,
      authenticated: true,
      scopes: 2,
    });
  });

  it('runs without one, reporting only public state', async () => {
    const gateway = fullGateway();
    const client = new Eventium({ baseUrl: BASE_URL, fetch: gateway.fetch, env: {} });
    const result = await quickstart.run(client);
    expect(result.authenticated).toBe(false);
    expect(result.scopes).toBe(0);
  });

  it('reports a rejected key as a rejected key', async () => {
    const gateway = fullGateway().route('GET', '/api/me/scopes', {
      status: 401,
      json: { error: 'Invalid API key' },
    });
    await expect(quickstart.run(exampleClient(gateway))).rejects.toThrow(/rejected/);
  });
});

describe('streamingChat', () => {
  it('collects text, evidence and completion', async () => {
    const gateway = fullGateway();
    await expect(streamingChat.run(exampleClient(gateway))).resolves.toEqual({
      text: 'Red is a colour.',
      evidenceCount: 1,
      grounded: true,
      completed: true,
    });
  });

  it('resumes with a last event id, re-sending the same client_request_id', async () => {
    const gateway = fullGateway();
    await expect(
      streamingChat.resume(exampleClient(gateway), {
        message: 'hi',
        threadId: THREAD,
        lastEventId: 'evt-2',
        clientRequestId: CLIENT_REQUEST_ID,
      }),
    ).resolves.toBe('Red is a colour.');
    expect(gateway.last.headers['last-event-id']).toBe('evt-2');
    // Re-attaching to the running turn depends on this value being the SAME
    // one the interrupted turn used. A fresh id makes the server start a
    // second execution instead, which is a silent duplicate run.
    expect((gateway.last.body as { client_request_id: string }).client_request_id).toBe(
      CLIENT_REQUEST_ID,
    );
  });

  it('stops early and reports the stream incomplete', async () => {
    const gateway = fullGateway();
    const text = await streamingChat.stopEarly(exampleClient(gateway), {
      message: 'hi',
      maxChars: 3,
    });
    expect(text).toBe('Red ');
  });

  it('reports a truncated stream rather than a short answer', async () => {
    const gateway = fullGateway().routeHandler('POST', '/api/chat/stream', () =>
      ndjsonResponse(HAPPY_STREAM.slice(0, 3)),
    );
    const error = (await streamingChat
      .run(exampleClient(gateway))
      .catch((e: unknown) => e)) as StreamError;
    expect(error.code).toBe('STREAM_TRUNCATED');
  });

  it('reports an honest no-evidence answer as grounded false, not an error', async () => {
    const gateway = fullGateway().routeHandler('POST', '/api/chat/stream', () =>
      ndjsonResponse([
        chatEvent(1, 'request.accepted'),
        chatEvent(2, 'atlas.no_evidence', {}),
        chatEvent(3, 'response.delta', { delta: 'I do not know.' }),
        chatEvent(4, 'done', {}),
      ]),
    );
    const result = await streamingChat.run(exampleClient(gateway));
    expect(result.grounded).toBe(false);
    expect(result.text).toBe('I do not know.');
    expect(result.completed).toBe(true);
  });

  it('passes an abort signal through', async () => {
    const gateway = fullGateway();
    const controller = new AbortController();
    const events = await streamingChat.withAbortSignal(exampleClient(gateway), {
      message: 'hi',
      signal: controller.signal,
    });
    expect((events).at(-1)?.type).toBe('done');
  });
});

describe('errorHandling', () => {
  it('succeeds when the call succeeds', async () => {
    await expect(errorHandling.run(exampleClient(fullGateway()))).resolves.toEqual({
      ingest: 'ok',
    });
  });

  it.each([
    [401, { error: 'Invalid API key' }, 'fix-credential'],
    [404, { error: 'no such project' }, 'check-identifier'],
    [409, { error: 'already exists' }, 'reconcile-state'],
    [400, { error: 'bad field' }, 'fix-request'],
    [422, { error: 'unprocessable' }, 'fix-request'],
    [429, { error: 'slow down' }, 'back-off'],
    [500, { error: 'boom' }, 'retry-later'],
  ])('classifies %i as %s', async (status, body, expected) => {
    const gateway = fullGateway().route('POST', '/api/documents/ingest', { status, json: body });
    await expect(errorHandling.run(exampleClient(gateway))).resolves.toEqual({ ingest: expected });
  });

  it('distinguishes a fail-closed gate from an outage', async () => {
    const gate = fullGateway().route('POST', '/api/documents/ingest', {
      status: 503,
      json: canonicalError('PLAN_LIMITS_NOT_CONFIGURED', 'gate'),
    });
    await expect(errorHandling.run(exampleClient(gate))).resolves.toEqual({
      ingest: 'escalate-dependency-gate',
    });

    const outage = fullGateway().route('POST', '/api/documents/ingest', {
      status: 503,
      json: { error: 'restarting' },
    });
    await expect(errorHandling.run(exampleClient(outage))).resolves.toEqual({
      ingest: 'retry-later',
    });
  });

  it('separates scope, plan and membership', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [canonicalError('SUBSCRIPTION_REQUIRED', 'pay'), 'upgrade-plan'],
      [
        canonicalError('SCOPE_NOT_PERMITTED', 'narrow', { capability: 'doc_write' }),
        'widen-key-scope',
      ],
      [canonicalError('NOT_A_MEMBER', 'outside'), 'check-membership'],
    ];
    for (const [body, expected] of cases) {
      const gateway = fullGateway().route('POST', '/api/documents/ingest', { status: 403, json: body });
      await expect(errorHandling.run(exampleClient(gateway))).resolves.toEqual({ ingest: expected });
    }
  });

  it('classifies transport failures', () => {
    expect(errorHandling.classify(new ServerError('x', { status: 500 }))).toBe('retry-later');
    expect(
      errorHandling.classify(new ServiceUnavailableError('x', { status: 503, retryable: true })),
    ).toBe('retry-later');
  });
});

describe('webhooks', () => {
  it('runs the lifecycle and cleans up', async () => {
    const gateway = fullGateway();
    await expect(webhooks.run(exampleClient(gateway))).resolves.toEqual({
      registered: true,
      deliveries: 1,
    });
    expect(gateway.count('DELETE', '/api/webhooks/endpoints/wh1')).toBe(1);
  });

  it('cleans up even when the test send fails', async () => {
    const gateway = fullGateway().route('POST', '/api/webhooks/test', {
      status: 500,
      json: { error: 'boom' },
    });
    await expect(webhooks.run(exampleClient(gateway))).rejects.toBeInstanceOf(ServerError);
    expect(gateway.count('DELETE', '/api/webhooks/endpoints/wh1')).toBe(1);
  });

  it('declines to subscribe when the catalogue is empty', async () => {
    const gateway = fullGateway().route('GET', '/api/webhooks/events', { json: { events: [] } });
    await expect(webhooks.run(exampleClient(gateway))).resolves.toEqual({
      registered: false,
      deliveries: 0,
    });
  });
});

describe('browserProxy', () => {
  it('builds a browser client with no credential', () => {
    const client = browserProxy.browserClient('https://app.test/api/eventium');
    expect(client.isAuthenticated).toBe(false);
    expect(client.baseUrl).toBe('https://app.test/api/eventium');
  });

  it('runs against a proxied gateway', async () => {
    const gateway = fullGateway();
    const client = new Eventium({ baseUrl: BASE_URL, fetch: gateway.fetch, env: {} });
    await expect(browserProxy.run(client)).resolves.toEqual({ healthy: true, hasKey: false });
  });

  it('forwards a turn with the scope taken from the server-side user record', async () => {
    const gateway = fullGateway();
    const stream = await browserProxy.handleChat(
      { id: 'u1', workspaceId: WORKSPACE },
      'hello',
      exampleClient(gateway),
    );
    const text = await new Response(stream).text();
    // The scope came from the user record, not from the message.
    expect((gateway.last.body as { workspace_id: string }).workspace_id).toBe(WORKSPACE);
    expect(text.trim().split('\n')).toHaveLength(5);
  });
});

describe('the README', () => {
  it('references only real client members', () => {
    const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
    const client = new Eventium({ apiKey: 'evk_x', env: {} }) as unknown as Record<string, unknown>;
    for (const match of readme.matchAll(/client\.([A-Za-z_][\w.]*)\(/g)) {
      const parts = (match[1] as string).split('.');
      let target: unknown = client;
      for (const part of parts) {
        expect(
          target !== null && typeof target === 'object' && part in (target),
          `README references client.${match[1]}, which does not exist`,
        ).toBe(true);
        target = (target as Record<string, unknown>)[part];
      }
      expect(typeof target, `client.${match[1]} is not callable`).toBe('function');
    }
  });
});
