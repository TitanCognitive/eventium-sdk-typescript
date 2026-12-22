/** NDJSON chat streaming: parsing, termination, cancellation, resumption. */

import { describe, expect, it } from 'vitest';

import {
  APIResponseValidationError,
  AuthenticationError,
  deltaText,
  Eventium,
  PermissionDeniedError,
  StreamError,
  type ChatEvent,
} from '../src/index.js';
import {
  BASE_URL,
  canonicalError,
  chatEvent,
  HAPPY_STREAM,
  jsonResponse,
  ndjsonResponse,
  ndjsonResponseFromText,
  CLIENT_REQUEST_ID,
  REQUEST_ID,
  THREAD,
} from './helpers.js';

function streamingClient(
  response: () => Response,
  capture?: Array<{ headers: Record<string, string>; body: unknown }>,
): Eventium {
  return new Eventium({
    apiKey: 'evk_x',
    baseUrl: BASE_URL,
    maxRetries: 0,
    env: {},
    fetch: (_input, init) => {
      if (capture) {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, name) => {
          headers[name.toLowerCase()] = value;
        });
        capture.push({
          headers,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
      }
      return Promise.resolve(response());
    },
  });
}

describe('parsing', () => {
  it('yields events in order', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const events = await stream.collect();
    expect(events.map((e) => e.type)).toEqual([
      'request.accepted',
      'atlas.evidence',
      'response.delta',
      'response.delta',
      'done',
    ]);
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it('concatenates delta text', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await expect(stream.text()).resolves.toBe('Red is a colour.');
  });

  it('contributes no text from non-delta events', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const evidence = (await stream.collect()).find((e) => e.type === 'atlas.evidence') as ChatEvent;
    expect(deltaText(evidence)).toBe('');
    expect(evidence.data?.source).toBe('doc-1');
  });

  it('marks the stream complete on a terminal event', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await stream.collect();
    expect(stream.completed).toBe(true);
    expect(stream.lastEventId).toBe('evt-5');
    expect(stream.requestId).toBe(REQUEST_ID);
  });

  it('handles a chunk boundary inside a JSON object', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM, { chunkSize: 7 }));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await expect(stream.text()).resolves.toBe('Red is a colour.');
  });

  it('parses a final line with no trailing newline', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM, { trailingNewline: false }));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const events = await stream.collect();
    expect(events.at(-1)?.type).toBe('done');
  });

  it('ignores blank lines', async () => {
    const text = `\n\n${HAPPY_STREAM.map((e) => JSON.stringify(e)).join('\n')}\n\n`;
    const client = streamingClient(() => ndjsonResponseFromText(text));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    expect(await stream.collect()).toHaveLength(5);
  });
});

describe('failure inside a 200', () => {
  it('throws StreamError on an error event', async () => {
    const client = streamingClient(() =>
      ndjsonResponse([
        chatEvent(1, 'request.accepted'),
        chatEvent(2, 'error', {
          code: 'ATLAS_UNAVAILABLE',
          message: 'memory authority unreachable',
          retryable: true,
        }),
      ]),
    );
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const error = (await stream.collect().catch((e: unknown) => e)) as StreamError;
    expect(error).toBeInstanceOf(StreamError);
    expect(error.code).toBe('ATLAS_UNAVAILABLE');
    expect(error.retryable).toBe(true);
    expect(error.requestId).toBe(REQUEST_ID);
    expect(error.details.message).toBe('memory authority unreachable');
  });

  it('throws on a truncated stream rather than looking successful', async () => {
    // The HTTP status was 200. Without a terminal event the turn is
    // incomplete, and silence here is how a caller ships a half answer.
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM.slice(0, 3)));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const error = (await stream.collect().catch((e: unknown) => e)) as StreamError;
    expect(error.code).toBe('STREAM_TRUNCATED');
    expect(error.retryable).toBe(true);
    expect(error.message).toContain('evt-3');
  });

  it('detects out-of-order sequences', async () => {
    const client = streamingClient(() =>
      ndjsonResponse([chatEvent(1, 'request.accepted'), chatEvent(1, 'response.delta', { delta: 'x' })]),
    );
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    const error = (await stream.collect().catch((e: unknown) => e)) as StreamError;
    expect(error.code).toBe('STREAM_OUT_OF_ORDER');
  });

  it('can relax sequence checking', async () => {
    const client = streamingClient(() =>
      ndjsonResponse([chatEvent(2, 'request.accepted'), chatEvent(1, 'done')]),
    );
    const stream = await client.streamNdjson('/api/chat/stream', {
      body: { message: 'hi' },
      strictSequence: false,
    });
    expect(await stream.collect()).toHaveLength(2);
  });

  it('treats a non-json line as a validation error', async () => {
    const text = `${JSON.stringify(chatEvent(1, 'request.accepted'))}\nthis is not json\n`;
    const client = streamingClient(() => ndjsonResponseFromText(text));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await expect(stream.collect()).rejects.toBeInstanceOf(APIResponseValidationError);
  });

  it('raises an http error before any event is yielded', async () => {
    const client = streamingClient(() =>
      jsonResponse(canonicalError('ENTITLEMENT_REQUIRED', 'no chat access'), 403),
    );
    const error = (await client.chat
      .stream({ message: 'hi', threadId: THREAD })
      .catch((e: unknown) => e)) as PermissionDeniedError;
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.code).toBe('ENTITLEMENT_REQUIRED');
  });

  it('raises a 401 before the stream opens', async () => {
    const client = streamingClient(() => jsonResponse({ error: 'Invalid API key' }, 401));
    await expect(client.chat.stream({ message: 'hi', threadId: THREAD })).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('rejects a 200 with no body', async () => {
    const client = streamingClient(() => new Response(null, { status: 200 }));
    await expect(client.chat.stream({ message: 'hi', threadId: THREAD })).rejects.toBeInstanceOf(
      APIResponseValidationError,
    );
  });
});

describe('cancellation and resumption', () => {
  it('breaking out of the loop cancels and reports incomplete', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    for await (const event of stream) {
      if (event.type === 'response.delta') break;
    }
    expect(stream.completed).toBe(false);
    expect(stream.lastEventId).toBe('evt-3');
  });

  it('close() is idempotent and safe mid-iteration', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await stream.close();
    await stream.close();
    expect(stream.completed).toBe(false);
  });

  it('sends Last-Event-ID when resuming', async () => {
    const capture: Array<{ headers: Record<string, string>; body: unknown }> = [];
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM), capture);
    const stream = await client.chat.stream({
      message: 'hi',
      threadId: THREAD,
      lastEventId: 'evt-3',
    });
    await stream.collect();
    expect(capture[0]?.headers['last-event-id']).toBe('evt-3');
  });

  it('carries the caller clientRequestId through a resume, unchanged', async () => {
    // The header alone does not resume a turn. `client_request_id` is the
    // turn's durable execution identity, so a reconnect that mints a FRESH one
    // makes the server dispatch a second execution rather than re-attaching to
    // the first -- a silent duplicate run, not a visible error. A caller
    // resuming must be able to pin it, which is what this asserts.
    const capture: Array<{ headers: Record<string, string>; body: unknown }> = [];
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM), capture);
    const stream = await client.chat.stream({
      message: 'hi',
      threadId: THREAD,
      clientRequestId: CLIENT_REQUEST_ID,
      lastEventId: 'evt-3',
    });
    await stream.collect();
    const body = capture[0]?.body as Record<string, unknown>;
    expect(body.client_request_id).toBe(CLIENT_REQUEST_ID);
    expect(capture[0]?.headers['last-event-id']).toBe('evt-3');
  });
});

describe('the request', () => {
  it('accepts ndjson and sends the message', async () => {
    const capture: Array<{ headers: Record<string, string>; body: unknown }> = [];
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM), capture);
    const stream = await client.chat.stream({ message: 'hi', threadId: THREAD });
    await stream.collect();
    expect(capture[0]?.headers.accept).toBe('application/x-ndjson');
    // `message` is an OBJECT since 0.1.3: the gateway answers
    // 422 "message must be an object." to the bare string this used to assert.
    expect((capture[0]?.body as { message: { content: string } }).message.content).toBe('hi');
  });

  it('serialises thread and scope arguments', async () => {
    const capture: Array<{ headers: Record<string, string>; body: unknown }> = [];
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM), capture);
    const stream = await client.chat.stream({
      message: 'hi',
      threadId: THREAD,
      workspaceId: '0b1d1b2a-0000-4000-8000-000000000001',
    });
    await stream.collect();
    const body = capture[0]?.body as Record<string, unknown>;
    expect(body.thread_id).toBe(THREAD);
    expect(body.workspace_id).toBe('0b1d1b2a-0000-4000-8000-000000000001');
  });

  it('refuses an empty message before sending anything', async () => {
    let sent = 0;
    const client = new Eventium({
      apiKey: 'evk_x',
      baseUrl: BASE_URL,
      env: {},
      fetch: () => {
        sent += 1;
        return Promise.resolve(ndjsonResponse(HAPPY_STREAM));
      },
    });
    await expect(client.chat.stream({ message: '   ', threadId: THREAD })).rejects.toThrow(
      /message/,
    );
    expect(sent).toBe(0);
  });

  it('refuses a non-uuid workspace id locally', async () => {
    const client = streamingClient(() => ndjsonResponse(HAPPY_STREAM));
    await expect(
      client.chat.stream({ message: 'hi', threadId: THREAD, workspaceId: 'not-a-uuid' }),
    ).rejects.toThrow(/workspaceId/);
  });
});
