/**
 * What the SDK actually puts on the wire for the two chat operations, and the
 * guard that makes the mock gateway capable of noticing.
 *
 * WHY THIS FILE EXISTS. Every release through 0.1.2 built requests the
 * deployed gateway refuses, and nine green test files said otherwise. Measured
 * against production on 2026-12-11:
 *
 *   POST /api/chat/threads   no Idempotency-Key -> 422 VALIDATION_FAILED,
 *                            details.field = "Idempotency-Key"
 *                            with the header   -> 201, thread created
 *   POST /api/chat/stream    {"message": "<str>"} -> 422
 *                            "message must be an object."
 *
 * Neither was visible offline, because `MockGateway` routed on `(method,
 * path)` and ignored headers and body shape. A mock that does not enforce the
 * contract's required parameters certifies conformance it never tested, which
 * is worse than having no mock because it produces evidence. The tests below
 * assert the request, not the round trip.
 */

import { describe, expect, it } from 'vitest';

import { Eventium, threadIdOf } from '../src/index.js';
import {
  BASE_URL,
  CLIENT_REQUEST_ID,
  CONTRACT_REQUIRED_HEADERS,
  makeClient,
  makeRetryingClient,
  MESSAGE_ID,
  MockGateway,
  ndjsonResponse,
  HAPPY_STREAM,
  THREAD,
  THREAD_CLIENT_ID,
  UUID_RE,
  WORKSPACE,
} from './helpers.js';

/** The five fields `POST /api/chat/stream` requires, walked against production. */
const STREAM_REQUIRED_FIELDS = [
  'schema_version',
  'thread_id',
  'client_request_id',
  'message',
  'mode',
] as const;

function streamGateway(): MockGateway {
  return new MockGateway().routeHandler('POST', '/api/chat/stream', () =>
    ndjsonResponse(HAPPY_STREAM),
  );
}

describe('the contract-derived required-header set', () => {
  it('is non-empty, which an inline read of the parameters would not be', () => {
    // THE REGRESSION THAT MATTERS MOST. Every parameter in this contract is
    // declared through `$ref`, so reading `operation.parameters` without
    // resolving gives objects with no `name`, no `in` and no `required` -- it
    // finds ZERO required headers and reports a clean result. If this set ever
    // goes empty, the guard below has gone blind while still passing.
    expect(CONTRACT_REQUIRED_HEADERS.size).toBeGreaterThan(0);
  });

  it('names Idempotency-Key on the five operations the contract requires it for', () => {
    for (const key of [
      'POST /api/chat/threads',
      'POST /api/chat/stream',
      'POST /api/media/uploads/init',
      'POST /api/workspaces/{workspace_id}/agent-selection',
      'POST /api/workspaces/{workspace_id}/memory-selection',
    ]) {
      expect(CONTRACT_REQUIRED_HEADERS.get(key), `${key} should require a header`).toContain(
        'Idempotency-Key',
      );
    }
  });
});

describe('the mock gateway refuses like production', () => {
  it('answers 422 VALIDATION_FAILED naming the field when the header is absent', async () => {
    // Driven through a raw fetch rather than a resource method, because the
    // resource methods can no longer produce this request -- which is the
    // point of the fix. This asserts the GUARD still bites.
    const gateway = new MockGateway().route('POST', '/api/chat/threads', { json: {}, status: 201 });
    const response = await gateway.fetch(`${BASE_URL}/api/chat/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(422);
    const payload = (await response.json()) as {
      error: { code: string; message: string; details: { field: string } };
    };
    expect(payload.error.code).toBe('VALIDATION_FAILED');
    expect(payload.error.message).toBe('Idempotency-Key is required.');
    expect(payload.error.details.field).toBe('Idempotency-Key');
  });

  it('refuses a non-safe method on a path the contract does NOT name', async () => {
    // The unconditional rule, which the contract cannot express. The gateway's
    // own `claim()` defaults to `required=True` across ~50 call sites while
    // the contract declares the header on five operations, so a client
    // implementing the contract exactly still omits it on the difference.
    expect(CONTRACT_REQUIRED_HEADERS.has('POST /api/documents/ingest')).toBe(false);
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', { status: 202 });
    const response = await gateway.fetch(`${BASE_URL}/api/documents/ingest`, {
      method: 'POST',
      body: '{}',
    });
    expect(response.status).toBe(422);
  });

  it('lets a safe method through without a key', async () => {
    const gateway = new MockGateway().route('GET', '/api/health', { json: { status: 'ok' } });
    const response = await gateway.fetch(`${BASE_URL}/api/health`, { method: 'GET' });
    expect(response.status).toBe(200);
  });

  it('checks a concrete path against its templated contract path', async () => {
    const gateway = new MockGateway().route('DELETE', '/api/api-keys/abc', {
      status: 204,
      contractPath: '/api/api-keys/{key_id}',
    });
    const refused = await gateway.fetch(`${BASE_URL}/api/api-keys/abc`, { method: 'DELETE' });
    expect(refused.status).toBe(422);
    const allowed = await gateway.fetch(`${BASE_URL}/api/api-keys/abc`, {
      method: 'DELETE',
      headers: { 'idempotency-key': 'k' },
    });
    expect(allowed.status).toBe(204);
  });
});

describe('Idempotency-Key on the wire', () => {
  it('is minted on thread create, which 422s without it in production', async () => {
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD } },
    });
    await makeClient(gateway).chat.threads.create({ clientThreadId: THREAD_CLIENT_ID });
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);
  });

  it('is minted on a stream', async () => {
    const gateway = streamGateway();
    const stream = await makeClient(gateway).chat.stream({ message: 'hi', threadId: THREAD });
    await stream.collect();
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);
  });

  it('is minted on a path the contract does NOT name it for', async () => {
    // `POST /api/documents/ingest` is not one of the five operations the
    // contract marks the header required on, and the gateway enforces it
    // anyway. This is the case rule 1 alone would miss.
    const gateway = new MockGateway().route('POST', '/api/documents/ingest', {
      status: 202,
      json: {},
    });
    await makeClient(gateway).documents.ingest({ content: 'hello' });
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);
  });

  it('is minted on a workspace selection, whose path is templated', async () => {
    const gateway = new MockGateway().route(
      'POST',
      `/api/workspaces/${WORKSPACE}/agent-selection`,
      { json: {}, contractPath: '/api/workspaces/{workspace_id}/agent-selection' },
    );
    await makeClient(gateway).workspaces.selectAgent(WORKSPACE, { agent_id: 'a1' });
    expect(gateway.last.headers['idempotency-key']).toMatch(UUID_RE);
    // METHOD CHECK, recorded because rust, php and swift send PUT here and the
    // gateway answers 405. TypeScript sends POST, which is correct.
    expect(gateway.last.method).toBe('POST');
  });

  it('is absent from a GET', async () => {
    const gateway = new MockGateway().route('GET', '/api/me/scopes', { json: { scopes: [] } });
    await makeClient(gateway).me.scopes();
    expect(gateway.last.headers['idempotency-key']).toBeUndefined();
  });

  it('takes the caller value over the minted one', async () => {
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD } },
    });
    await makeClient(gateway).chat.threads.create({
      clientThreadId: THREAD_CLIENT_ID,
      idempotencyKey: 'caller-chose-this',
    });
    expect(gateway.last.headers['idempotency-key']).toBe('caller-chose-this');
  });

  it('is the SAME value on every attempt of one retried call', async () => {
    // This is what makes sending a key safe rather than merely conformant: a
    // retried write must be deduplicated server-side, which requires the key
    // to be stable for the logical call. A key minted per ATTEMPT would be
    // indistinguishable from this test's perspective unless the values are
    // compared, so they are.
    const gateway = new MockGateway().routeSequence('POST', '/api/media/uploads/init', [
      { status: 503, json: { error: 'down' } },
      { status: 200, json: { upload_id: 'u1' } },
    ]);
    await makeRetryingClient(gateway).media.initUpload(
      { filename: 'a.png' },
      { idempotencyKey: 'stable-across-attempts' },
    );
    const keys = gateway.requests
      .filter((r) => r.path === '/api/media/uploads/init')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });
});

describe('the thread-create envelope', () => {
  it('unwraps { schema_version, thread } so the returned thread has an id', async () => {
    // THE DEFECT THIS GUARDS, measured in the gateway handler rather than
    // inferred: the 201 ends
    //   response_body = {"schema_version": "1.0", "thread": _thread_public(...)}
    // and the published contract declares NO schema for the response -- only
    // the description "ThreadV1" -- so a reader of the contract alone gets it
    // wrong, and the SDK did. Returning the decoded body unchanged handed the
    // caller an object whose `id` was undefined from a wholly successful
    // create, with nothing thrown and nothing logged. java and kotlin both
    // shipped exactly that.
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { schema_version: '1.0', thread: { id: THREAD, title: 'T', mode: 'single' } },
    });
    const thread = await makeClient(gateway).chat.threads.create();
    expect(thread.id).toBe(THREAD);
    expect(thread.title).toBe('T');
    // The envelope key must not survive onto the returned object.
    expect((thread as Record<string, unknown>).schema_version).toBeUndefined();
  });

  it('still accepts a flat thread body', async () => {
    // Several fixtures in this repository return it flat, and a caller may
    // have unwrapped already. Preferring the envelope is unambiguous because
    // the real response has no top-level `id` to compete with it.
    const gateway = new MockGateway().route('POST', '/api/chat/threads', {
      status: 201,
      json: { id: THREAD },
    });
    const thread = await makeClient(gateway).chat.threads.create();
    expect(thread.id).toBe(THREAD);
  });

  it('threadIdOf reads an id through the envelope and through the flat shape', () => {
    expect(threadIdOf({ thread: { id: THREAD } } as never)).toBe(THREAD);
    expect(threadIdOf({ id: THREAD })).toBe(THREAD);
    expect(threadIdOf({ thread_id: THREAD })).toBe(THREAD);
  });

  it('threadIdOf throws rather than returning undefined when no id is present', () => {
    // The whole failure mode was an id silently becoming undefined, so the
    // accessor must be loud. A non-null assertion at the call site would have
    // reproduced the original bug one layer up.
    expect(() => threadIdOf({} as never)).toThrow(/neither id nor thread_id/);
    expect(() => threadIdOf({ thread: {} } as never)).toThrow(/neither id nor thread_id/);
  });

  it('create then stream works end to end against the real response shapes', async () => {
    // The flow the README prints. It passed before this fix only because the
    // fixture was flat.
    const gateway = new MockGateway()
      .route('POST', '/api/chat/threads', {
        status: 201,
        json: { schema_version: '1.0', thread: { id: THREAD } },
      })
      .routeHandler('POST', '/api/chat/stream', () => ndjsonResponse(HAPPY_STREAM));
    const client = makeClient(gateway);
    const thread = await client.chat.threads.create();
    const stream = await client.chat.stream({ message: 'hi', threadId: threadIdOf(thread) });
    await stream.collect();
    expect((gateway.last.body as Record<string, unknown>).thread_id).toBe(THREAD);
  });
});

describe('the chat.stream body', () => {
  async function sentBody(
    params: Parameters<Eventium['chat']['stream']>[0],
  ): Promise<Record<string, unknown>> {
    const gateway = streamGateway();
    const stream = await makeClient(gateway).chat.stream(params);
    await stream.collect();
    return gateway.last.body as Record<string, unknown>;
  }

  it('carries all five fields the operation requires', async () => {
    const body = await sentBody({ message: 'hi', threadId: THREAD });
    for (const field of STREAM_REQUIRED_FIELDS) {
      expect(Object.keys(body), `${field} is required and was not sent`).toContain(field);
    }
    expect(body.schema_version).toBe('1.0');
    expect(body.thread_id).toBe(THREAD);
    expect(body.mode).toBe('auto');
    expect(body.client_request_id).toMatch(UUID_RE);
  });

  it('sends message as an OBJECT with a UUID id, not a bare string', async () => {
    // Production answers 422 "message must be an object." to the string form
    // that every release through 0.1.2 sent. `message.id` is required by the
    // server but is NOT surfaced at the top level of the published schema, so
    // a reader of the contract alone would not know to send it.
    const body = await sentBody({ message: 'hi', threadId: THREAD });
    expect(typeof body.message).toBe('object');
    const message = body.message as Record<string, unknown>;
    expect(message.content).toBe('hi');
    expect(message.id).toMatch(UUID_RE);
  });

  it('accepts an object message and validates rather than trusts its id', async () => {
    const body = await sentBody({
      message: { content: 'hi', id: MESSAGE_ID },
      threadId: THREAD,
    });
    expect((body.message as Record<string, unknown>).id).toBe(MESSAGE_ID);

    const minted = await sentBody({ message: { content: 'hi' }, threadId: THREAD });
    expect((minted.message as Record<string, unknown>).id).toMatch(UUID_RE);

    const client = makeClient(streamGateway());
    await expect(
      client.chat.stream({ message: { content: 'hi', id: 'not-a-uuid' }, threadId: THREAD }),
    ).rejects.toThrow(/message\.id/);
    await expect(
      client.chat.stream({ message: { id: MESSAGE_ID }, threadId: THREAD }),
    ).rejects.toThrow(/content/);
  });

  it('requires thread_id, locally and by name', async () => {
    // It was OPTIONAL through 0.1.2, which made the one-argument call printed
    // in our own README construct a request that cannot succeed. Raising here
    // turns a confusing 422 from the gateway into a sentence naming the
    // missing argument.
    const client = makeClient(streamGateway());
    await expect(
      client.chat.stream({ message: 'hi' } as unknown as { message: string; threadId: string }),
    ).rejects.toThrow(/threadId/);
  });

  it('closes mode to the stream enum, which is NOT the thread enum', async () => {
    // `single`/`multi` belong to thread creation. Conflating the two sends a
    // value this operation accepts none of.
    const client = makeClient(streamGateway());
    await expect(
      client.chat.stream({
        message: 'hi',
        threadId: THREAD,
        mode: 'single' as unknown as 'auto',
      }),
    ).rejects.toThrow(/mode/);
    for (const mode of ['auto', 'write', 'rule'] as const) {
      const body = await sentBody({ message: 'hi', threadId: THREAD, mode });
      expect(body.mode).toBe(mode);
    }
  });

  it('honours a caller client_request_id, which is how a turn resumes', async () => {
    const body = await sentBody({
      message: 'hi',
      threadId: THREAD,
      clientRequestId: CLIENT_REQUEST_ID,
    });
    expect(body.client_request_id).toBe(CLIENT_REQUEST_ID);
  });

  it('enforces the servers 10000-char content bound, measured after trimming', async () => {
    // The gateway applies `_clean_text(..., maximum=10_000, required=True)`,
    // which TRIMS FIRST and then refuses anything longer or empty. The trim
    // order matters: a client measuring the untrimmed length would refuse a
    // message the server accepts, which is a worse failure than the round trip
    // it saves.
    const client = makeClient(streamGateway());
    const atTheBound = 'x'.repeat(10_000);
    const body = await sentBody({ message: atTheBound, threadId: THREAD });
    expect((body.message as { content: string }).content).toHaveLength(10_000);

    // Exactly at the bound plus surrounding whitespace is still accepted,
    // because the server trims before it measures.
    const padded = await sentBody({ message: `  ${atTheBound}  `, threadId: THREAD });
    expect((padded.message as { content: string }).content).toHaveLength(10_000);

    await expect(
      client.chat.stream({ message: 'x'.repeat(10_001), threadId: THREAD }),
    ).rejects.toThrow(/10000 characters/);
    await expect(
      client.chat.stream({ message: { content: 'x'.repeat(10_001) }, threadId: THREAD }),
    ).rejects.toThrow(/message\.content/);
  });

  it('puts client_request_id at the TOP level, not inside message', async () => {
    // The gateway reads `body.get("client_request_id")` and
    // `message.get("id")` -- two different levels. Nesting the request id
    // inside `message` would leave the required top-level field absent.
    const body = await sentBody({ message: 'hi', threadId: THREAD });
    expect(body.client_request_id).toMatch(UUID_RE);
    expect((body.message as Record<string, unknown>).client_request_id).toBeUndefined();
  });

  it('forwards the non-contract scope fields it already sent', async () => {
    const body = await sentBody({ message: 'hi', threadId: THREAD, workspaceId: WORKSPACE });
    expect(body.workspace_id).toBe(WORKSPACE);
  });
});
