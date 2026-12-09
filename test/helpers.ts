/**
 * Shared test helpers.
 *
 * The offline suite talks to an in-process mock `fetch`, never the network.
 * Two properties make the mock worth trusting:
 *
 * - its routes are **checked against the pinned contract** at registration
 *   time, so a test cannot assert behaviour for an operation Eventium does not
 *   actually publish;
 * - its error bodies are **the three dialects observed live on 2026-11-11**,
 *   copied from the Python SDK's
 *   `docs/evidence/live-verification-20261111.json`, not invented.
 */

import { contractSnapshot, Eventium, type EventiumOptions } from '../src/index.js';

const CONTRACT_PATHS = new Set(Object.keys(contractSnapshot().paths));

export const BASE_URL = 'https://api.eventium.test';
export const TEST_KEY = 'evk_test_key_not_a_real_credential';

/** Recorded live: the credential layer answers before any handler runs. */
export const LIVE_401_NO_CREDENTIAL = { error: 'Missing bearer token or API key' };
export const LIVE_401_BAD_KEY = { error: 'Invalid API key' };
export const LIVE_405_UNROUTED = {
  code: 405,
  message: 'The method is not allowed for the requested URL.',
  response: 'ERROR',
};

export function canonicalError(
  code: string,
  message: string,
  extra: {
    retryable?: boolean;
    requestId?: string;
    details?: Record<string, unknown>;
    capability?: string;
  } = {},
): Record<string, unknown> {
  const error: Record<string, unknown> = {
    schema_version: 'eventium.error.v1',
    code,
    message,
    retryable: extra.retryable ?? false,
    request_id: extra.requestId ?? '11111111-2222-3333-4444-555555555555',
    details: extra.details ?? {},
  };
  if (extra.capability) error.capability = extra.capability;
  return { error };
}

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}

type Handler = (request: RecordedRequest) => Response;

interface RouteOptions {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  /** The templated contract path, when the route carries a concrete id. */
  contractPath?: string;
}

/** A contract-checked mock of the Eventium gateway. */
export class MockGateway {
  readonly requests: RecordedRequest[] = [];
  private readonly routes = new Map<string, Handler>();

  constructor(private readonly enforceContract = true) {}

  private assertPublished(path: string): void {
    if (!this.enforceContract) return;
    if (!CONTRACT_PATHS.has(path)) {
      throw new Error(
        `${path} is not in the pinned Eventium contract; a test must not ` +
          'assert behaviour for an unpublished operation',
      );
    }
  }

  route(method: string, path: string, options: RouteOptions = {}): this {
    this.assertPublished(options.contractPath ?? path);
    this.routes.set(`${method.toUpperCase()} ${path}`, () =>
      options.text !== undefined
        ? new Response(options.text, { status: options.status ?? 200, headers: options.headers })
        : jsonResponse(options.json, options.status ?? 200, options.headers),
    );
    return this;
  }

  /**
   * Responses consumed one per call, the last one repeating.
   *
   * Used by the retry tests: "fail, fail, then succeed" is the only way to
   * prove a retry actually happened rather than being configured.
   */
  routeSequence(
    method: string,
    path: string,
    responses: Array<{ status: number; json?: unknown; headers?: Record<string, string> }>,
    options: { contractPath?: string } = {},
  ): this {
    this.assertPublished(options.contractPath ?? path);
    let index = 0;
    this.routes.set(`${method.toUpperCase()} ${path}`, () => {
      const chosen = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      return jsonResponse(chosen.json, chosen.status, chosen.headers);
    });
    return this;
  }

  routeHandler(method: string, path: string, handler: Handler, options: { contractPath?: string } = {}): this {
    this.assertPublished(options.contractPath ?? path);
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
    return this;
  }

  /** The `fetch` implementation to hand to the client. */
  fetch: typeof fetch = (input, init) => {
    const url = new URL(urlOf(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const recorded: RecordedRequest = {
      method,
      url: url.toString(),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers,
      rawBody,
      body: rawBody ? safeParse(rawBody) : undefined,
    };
    this.requests.push(recorded);

    const handler = this.routes.get(`${method} ${url.pathname}`);
    if (!handler) {
      // Mirrors the real gateway: an unrouted path is 405, not 404.
      return Promise.resolve(jsonResponse(LIVE_405_UNROUTED, 405));
    }
    return Promise.resolve(handler(recorded));
  };

  get last(): RecordedRequest {
    const request = this.requests.at(-1);
    if (!request) throw new Error('no request was recorded');
    return request;
  }

  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method.toUpperCase() && r.path === path).length;
  }
}

/** Resolve `fetch`'s first argument to a URL string. */
export function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  if (body === undefined) {
    return new Response(null, { status, headers });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function ndjsonResponse(
  events: Array<Record<string, unknown>>,
  options: { status?: number; trailingNewline?: boolean; chunkSize?: number } = {},
): Response {
  const text =
    events.map((event) => JSON.stringify(event)).join('\n') +
    (options.trailingNewline === false ? '' : '\n');
  return ndjsonResponseFromText(text, options);
}

export function ndjsonResponseFromText(
  text: string,
  options: { status?: number; chunkSize?: number } = {},
): Response {
  const encoder = new TextEncoder();
  const chunkSize = options.chunkSize;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunkSize === undefined) {
        controller.enqueue(encoder.encode(text));
      } else {
        for (let i = 0; i < text.length; i += chunkSize) {
          controller.enqueue(encoder.encode(text.slice(i, i + chunkSize)));
        }
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: options.status ?? 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

/** A client wired to a mock gateway, with retries off unless asked for. */
export function makeClient(
  gateway: MockGateway,
  overrides: Partial<EventiumOptions> & { logger?: unknown } = {},
): Eventium {
  return new Eventium({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetch: gateway.fetch,
    maxRetries: 0,
    env: {},
    ...(overrides as EventiumOptions),
  });
}

/** A client with retries on and a backoff short enough for a test. */
export function makeRetryingClient(gateway: MockGateway, maxRetries = 3): Eventium {
  return new Eventium({
    apiKey: TEST_KEY,
    baseUrl: BASE_URL,
    fetch: gateway.fetch,
    env: {},
    retry: { maxRetries, initialBackoffMs: 1, maxBackoffMs: 2, maxRetryAfterMs: 10 },
  });
}

export const WORKSPACE = '0b1d1b2a-0000-4000-8000-000000000001';
export const PROJECT = '0b1d1b2a-0000-4000-8000-000000000002';
export const THREAD_CLIENT_ID = '0b1d1b2a-0000-4000-8000-000000000003';

export const REQUEST_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

export function chatEvent(
  sequence: number,
  type: string,
  data: Record<string, unknown> = {},
  eventId?: string,
): Record<string, unknown> {
  return {
    schema_version: 'eventium.chat.event.v1',
    event_id: eventId ?? `evt-${sequence}`,
    request_id: REQUEST_ID,
    sequence,
    type,
    data,
    occurred_at: `2026-11-11T12:00:0${Math.min(sequence, 9)}Z`,
  };
}

export const HAPPY_STREAM = [
  chatEvent(1, 'request.accepted'),
  chatEvent(2, 'atlas.evidence', { source: 'doc-1', score: 0.91 }),
  chatEvent(3, 'response.delta', { delta: 'Red ' }),
  chatEvent(4, 'response.delta', { delta: 'is a colour.' }),
  chatEvent(5, 'done', { message_id: 'm-1' }),
];

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
