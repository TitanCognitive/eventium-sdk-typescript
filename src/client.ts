/**
 * The Eventium client.
 *
 * One request loop owns four concerns that are easy to get subtly wrong and
 * should exist exactly once:
 *
 * 1. **Credential placement** — a header, never a query string, attached here
 *    rather than by each resource method.
 * 2. **Error translation** — every non-2xx becomes a typed error carrying the
 *    machine-readable `code` and the server's own `retryable` statement.
 * 3. **Retries** — bounded, jittered, and refused for non-idempotent methods
 *    unless the server or the caller said a replay is safe.
 * 4. **Redirects** — not followed by default, and never followed across
 *    origins while carrying a credential.
 *
 * There is one class rather than a sync/async pair, because JavaScript has no
 * synchronous HTTP. The method names, arguments and error types match the
 * Python SDK's so that moving between them is uneventful.
 */

import {
  backoffMs,
  describeOptions,
  ENV_API_KEY,
  redirectIsSafe,
  resolveOptions,
  SAFE_METHODS,
  shouldRetryConnection,
  shouldRetryStatus,
  type EventiumOptions,
  type ResolvedOptions,
} from './config.js';
import {
  APIAbortError,
  APIConnectionError,
  APIResponseValidationError,
  APITimeoutError,
  AuthenticationError,
  errorFromResponse,
  EventiumConfigError,
} from './errors.js';
import { redactBody, redactHeaders } from './redaction.js';
import { AgentStream } from './agentStream.js';
import { ChatStream } from './streaming.js';
import { VERSION } from './version.js';

import {
  ApiKeysResource,
  ChatResource,
  DocumentsResource,
  HealthResource,
  MarketplaceResource,
  McpResource,
  MediaResource,
  MeResource,
  PlatformResource,
  SkillsResource,
  WebhooksResource,
  DevAgentResource,
  DeveloperResource,
  WorkspacesResource,
} from './resources/index.js';
import { newIdempotencyKey } from './resources/shared.js';

/** A hard ceiling on redirect hops, independent of `followRedirects`. */
const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Optional logger. `console` satisfies it; so does pino, bunyan or winston. */
export interface Logger {
  debug?(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
  warn?(message: string, meta?: unknown): void;
}

export interface RequestSpec {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  requestId?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
  /** When false, a non-JSON 2xx body is returned as text rather than thrown. */
  expectJson?: boolean;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    out[name.toLowerCase()] = value;
  });
  return out;
}

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  const media = value.split(';')[0]!.trim().toLowerCase();
  return media === 'application/json' || media === 'application/problem+json' || media === 'text/json';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Combine the caller's `AbortSignal` with a timeout.
 *
 * Kept distinguishable on purpose: a caller cancelling and a budget elapsing
 * are different events, and reporting a user-initiated cancel as a timeout
 * sends whoever is debugging it to the wrong place.
 */
function withTimeout(
  timeoutMs: number,
  signal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timedOut,
  };
}

export class Eventium {
  readonly health: HealthResource;
  readonly platform: PlatformResource;
  readonly me: MeResource;
  readonly apiKeys: ApiKeysResource;
  readonly webhooks: WebhooksResource;
  readonly chat: ChatResource;
  readonly mcp: McpResource;
  readonly skills: SkillsResource;
  readonly marketplace: MarketplaceResource;
  readonly documents: DocumentsResource;
  readonly media: MediaResource;
  readonly workspaces: WorkspacesResource;
  readonly devAgent: DevAgentResource;
  readonly developer: DeveloperResource;

  readonly #resolved: ResolvedOptions;
  readonly #logger?: Logger;

  constructor(options: EventiumOptions & { logger?: Logger } = {}) {
    this.#resolved = resolveOptions(options, VERSION);
    this.#logger = options.logger;

    this.health = new HealthResource(this);
    this.platform = new PlatformResource(this);
    this.me = new MeResource(this);
    this.apiKeys = new ApiKeysResource(this);
    this.webhooks = new WebhooksResource(this);
    this.chat = new ChatResource(this);
    this.mcp = new McpResource(this);
    this.skills = new SkillsResource(this);
    this.marketplace = new MarketplaceResource(this);
    this.documents = new DocumentsResource(this);
    this.media = new MediaResource(this);
    this.workspaces = new WorkspacesResource(this);
    this.devAgent = new DevAgentResource(this);
    this.developer = new DeveloperResource(this);
  }

  get baseUrl(): string {
    return this.#resolved.baseUrl;
  }

  /**
   * Whether a credential was configured.
   *
   * Says a credential is *present*, not that it is valid; only a request can
   * establish that. {@link verifyCredential} does exactly that against the
   * cheapest authenticated operation.
   */
  get isAuthenticated(): boolean {
    return Boolean(this.#resolved.apiKey ?? this.#resolved.bearerToken);
  }

  /** A redaction-safe description of the resolved configuration. */
  describe(): Record<string, unknown> {
    return describeOptions(this.#resolved);
  }

  /** Node prints this instead of the raw fields, so no key leaks into a log. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `Eventium ${JSON.stringify(this.describe())}`;
  }

  toJSON(): Record<string, unknown> {
    return this.describe();
  }

  private buildHeaders(spec: RequestSpec, accept: string): Headers {
    const headers = new Headers({
      accept,
      'user-agent': this.#resolved.userAgent,
    });
    for (const [name, value] of Object.entries(this.#resolved.defaultHeaders)) {
      headers.set(name, value);
    }
    if (this.#resolved.apiKey) headers.set('x-api-key', this.#resolved.apiKey);
    else if (this.#resolved.bearerToken) {
      headers.set('authorization', `Bearer ${this.#resolved.bearerToken}`);
    }
    // Idempotency-Key on EVERY non-safe method, caller value first and a
    // minted UUID as the fallback.
    //
    // WHY UNCONDITIONALLY, rather than on the five operations the contract
    // names as requiring it. The contract understates the requirement: the
    // gateway's `IdempotencyService.claim()` defaults to `required=True` and
    // is called from ~50 non-test call sites, exactly one of which opts out,
    // while the published document marks the header required on five
    // operations. Implementing the contract exactly therefore still omits the
    // header wherever those sets differ. Measured against production on
    // 2026-12-11, `POST /api/chat/threads` without it answers
    // `422 VALIDATION_FAILED, details.field = "Idempotency-Key"`. The
    // product's own web client sets it on every non-GET/HEAD request and does
    // not consult the contract at all.
    //
    // This is the ONE place it happens, so every operation is covered and a
    // new resource method cannot forget it. `buildHeaders` is called once per
    // logical call — before the retry loop, with the resulting `Headers`
    // reused for every attempt — so all attempts of one call carry the SAME
    // key and a retried write is deduplicated rather than applied twice.
    //
    // Note what is deliberately NOT done here: `spec.idempotencyKey` is left
    // untouched, because the retry predicates read it to decide whether an
    // unsafe method may be replayed. Minting into it would silently make the
    // SDK auto-retry POSTs on every path. See `shouldRetryStatus`.
    if (!SAFE_METHODS.has(spec.method.toUpperCase())) {
      headers.set('idempotency-key', spec.idempotencyKey || newIdempotencyKey());
    } else if (spec.idempotencyKey) {
      // A caller who explicitly passes one on a safe method still gets it.
      headers.set('idempotency-key', spec.idempotencyKey);
    }
    // The gateway echoes X-Request-ID into error envelopes, which is how a
    // caller correlates a failure with their own logs.
    if (spec.requestId) headers.set('x-request-id', spec.requestId);
    if (spec.body !== undefined) headers.set('content-type', 'application/json');
    for (const [name, value] of Object.entries(spec.headers ?? {})) {
      headers.set(name, value);
    }
    return headers;
  }

  private buildUrl(path: string, query: RequestSpec['query']): string {
    const url = new URL(this.#resolved.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url.toString();
  }

  private redirectTarget(response: Response, url: string): string | undefined {
    if (!REDIRECT_STATUSES.has(response.status)) return undefined;
    if (!this.#resolved.followRedirects) return undefined;
    const location = response.headers.get('location');
    if (!location) return undefined;
    const { allowed, reason } = redirectIsSafe(url, location);
    if (!allowed) {
      this.#logger?.warn?.(
        `eventium refused a redirect while holding a credential: ${reason}`,
      );
      return undefined;
    }
    return new URL(location, url).toString();
  }

  /**
   * Send one request and return the decoded JSON body.
   *
   * Throws a subclass of `APIStatusError` for any non-2xx, and
   * `APIConnectionError` when no response was produced at all.
   */
  async request<T = unknown>(spec: RequestSpec): Promise<T> {
    const method = spec.method.toUpperCase();
    let url = this.buildUrl(spec.path, spec.query);
    const headers = this.buildHeaders(spec, 'application/json');
    const payload = spec.body === undefined ? undefined : JSON.stringify(spec.body);

    this.#logger?.debug?.('eventium request', {
      method,
      url,
      headers: redactHeaders(headers),
      body: spec.body === undefined ? undefined : redactBody(spec.body),
    });

    const { retry } = this.#resolved;
    let attempt = 0;
    let hops = 0;

    for (;;) {
      const budget = withTimeout(spec.timeoutMs ?? this.#resolved.timeout.request, spec.signal);
      let response: Response;
      try {
        response = await this.#resolved.fetch(url, {
          method,
          headers,
          body: payload,
          // Handled in this class so a cross-origin hop cannot carry the
          // credential; the platform must not follow them on its own.
          redirect: 'manual',
          signal: budget.signal,
          ...(this.#resolved.credentials ? { credentials: this.#resolved.credentials } : {}),
        });
      } catch (cause) {
        const wasTimeout = budget.timedOut();
        budget.cleanup();
        if (spec.signal?.aborted && !wasTimeout) {
          throw new APIAbortError(`${method} ${spec.path} was aborted by the caller`);
        }
        if (attempt < retry.maxRetries && shouldRetryConnection(method, spec.idempotencyKey)) {
          const wait = backoffMs(retry, attempt);
          this.#logger?.info?.('eventium retry', {
            method,
            path: spec.path,
            attempt: attempt + 1,
            waitMs: Math.round(wait),
            reason: wasTimeout ? 'timeout' : 'connection error',
          });
          await sleep(wait);
          attempt += 1;
          continue;
        }
        if (wasTimeout) {
          throw new APITimeoutError(`${method} ${spec.path} timed out`, { cause });
        }
        throw new APIConnectionError(
          `${method} ${spec.path} failed before a response arrived: ${String(cause)}`,
          { cause },
        );
      }
      budget.cleanup();

      const target = this.redirectTarget(response, url);
      if (target && hops < MAX_REDIRECTS) {
        hops += 1;
        url = target;
        continue;
      }

      const rawBody = await response.text();
      const responseHeaders = headersToRecord(response.headers);
      const decoded =
        rawBody && isJsonContentType(responseHeaders['content-type'])
          ? safeParse(rawBody)
          : undefined;

      this.#logger?.debug?.('eventium response', {
        method,
        path: spec.path,
        status: response.status,
        requestId: responseHeaders['x-request-id'] ?? '-',
      });

      if (response.status >= 300) {
        const error = errorFromResponse(response.status, responseHeaders, decoded, rawBody);
        if (attempt < retry.maxRetries && shouldRetryStatus(error, method, spec.idempotencyKey)) {
          const wait = backoffMs(retry, attempt, error.retryAfter);
          this.#logger?.info?.('eventium retry', {
            method,
            path: spec.path,
            attempt: attempt + 1,
            waitMs: Math.round(wait),
            reason: error.code,
          });
          await sleep(wait);
          attempt += 1;
          continue;
        }
        throw error;
      }

      if (spec.expectJson === false) return rawBody as T;
      if (!rawBody) return undefined as T;
      if (decoded === undefined) {
        throw new APIResponseValidationError(
          `${method} ${spec.path} returned ${response.status} with a non-JSON body`,
          rawBody.slice(0, 500),
        );
      }
      return decoded as T;
    }
  }

  /**
   * Open an `application/x-ndjson` stream.
   *
   * The HTTP status is checked before the first event is yielded, so an
   * authentication or entitlement failure throws immediately rather than
   * appearing as an empty stream.
   */
  /**
   * Open a Server-Sent Events stream.
   *
   * Separate from {@link streamNdjson} because the two routes answer
   * different framings and the readers are not interchangeable:
   * `/api/chat/stream` is `application/x-ndjson`, `/api/dev/agent/turn` is
   * `text/event-stream`.
   *
   * Two deliberate differences from the NDJSON path, both forced by the
   * contract rather than chosen:
   *
   * - **No `lastEventId`.** This route does not accept `Last-Event-ID`, so
   *   there is no resume and an interrupted turn is re-run. Accepting the
   *   parameter and dropping it would be worse than not offering it.
   * - **`idempotencyKey` instead.** The contract declares `Idempotency-Key`
   *   as optional on this operation, and given there is no resume it is the
   *   only thing that makes a retry safe.
   */
  async streamSse(
    path: string,
    spec: {
      body?: unknown;
      headers?: Record<string, string>;
      idempotencyKey?: string;
      requestId?: string;
      signal?: AbortSignal;
      strictSequence?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<AgentStream> {
    const headers = this.buildHeaders(
      {
        method: 'POST',
        path,
        body: spec.body,
        headers: {
          ...(spec.idempotencyKey ? { 'idempotency-key': spec.idempotencyKey } : {}),
          ...spec.headers,
        },
        requestId: spec.requestId,
      },
      'text/event-stream',
    );
    const url = this.buildUrl(path, undefined);

    this.#logger?.debug?.('eventium sse stream', {
      url,
      headers: redactHeaders(headers),
      body: spec.body === undefined ? undefined : redactBody(spec.body),
    });

    const budget = withTimeout(spec.timeoutMs ?? this.#resolved.timeout.stream, spec.signal);
    let response: Response;
    try {
      response = await this.#resolved.fetch(url, {
        method: 'POST',
        headers,
        body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
        redirect: 'manual',
        signal: budget.signal,
        ...(this.#resolved.credentials ? { credentials: this.#resolved.credentials } : {}),
      });
    } catch (cause) {
      const wasTimeout = budget.timedOut();
      budget.cleanup();
      if (spec.signal?.aborted && !wasTimeout) {
        throw new APIAbortError(`POST ${path} was aborted by the caller`);
      }
      if (wasTimeout) {
        throw new APITimeoutError(`POST ${path} timed out before the stream opened`, { cause });
      }
      throw new APIConnectionError(
        `POST ${path} failed before the stream opened: ${String(cause)}`,
        { cause },
      );
    }

    if (response.status >= 300) {
      const rawBody = await response.text();
      const responseHeaders = headersToRecord(response.headers);
      budget.cleanup();
      throw errorFromResponse(
        response.status,
        responseHeaders,
        isJsonContentType(responseHeaders['content-type']) ? safeParse(rawBody) : undefined,
        rawBody,
      );
    }

    if (!response.body) {
      budget.cleanup();
      throw new APIResponseValidationError(`POST ${path} returned 200 with no response body`);
    }

    return new AgentStream(response.body, budget.cleanup, spec.strictSequence ?? true);
  }

  async streamNdjson(
    path: string,
    spec: {
      body?: unknown;
      headers?: Record<string, string>;
      lastEventId?: string;
      requestId?: string;
      /** Overrides the key the transport would otherwise mint for this call. */
      idempotencyKey?: string;
      signal?: AbortSignal;
      strictSequence?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<ChatStream> {
    const headers = this.buildHeaders(
      {
        method: 'POST',
        path,
        body: spec.body,
        headers: {
          ...(spec.lastEventId ? { 'last-event-id': spec.lastEventId } : {}),
          ...spec.headers,
        },
        requestId: spec.requestId,
        idempotencyKey: spec.idempotencyKey,
      },
      'application/x-ndjson',
    );
    const url = this.buildUrl(path, undefined);

    this.#logger?.debug?.('eventium stream', {
      url,
      headers: redactHeaders(headers),
      body: spec.body === undefined ? undefined : redactBody(spec.body),
    });

    // The stream budget covers the whole response, which may legitimately
    // stay open for minutes; it is not the request budget.
    const budget = withTimeout(spec.timeoutMs ?? this.#resolved.timeout.stream, spec.signal);
    let response: Response;
    try {
      response = await this.#resolved.fetch(url, {
        method: 'POST',
        headers,
        body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
        redirect: 'manual',
        signal: budget.signal,
        ...(this.#resolved.credentials ? { credentials: this.#resolved.credentials } : {}),
      });
    } catch (cause) {
      const wasTimeout = budget.timedOut();
      budget.cleanup();
      if (spec.signal?.aborted && !wasTimeout) {
        throw new APIAbortError(`POST ${path} was aborted by the caller`);
      }
      if (wasTimeout) {
        throw new APITimeoutError(`POST ${path} timed out before the stream opened`, { cause });
      }
      throw new APIConnectionError(
        `POST ${path} failed before the stream opened: ${String(cause)}`,
        { cause },
      );
    }

    if (response.status >= 300) {
      const rawBody = await response.text();
      const responseHeaders = headersToRecord(response.headers);
      budget.cleanup();
      throw errorFromResponse(
        response.status,
        responseHeaders,
        isJsonContentType(responseHeaders['content-type']) ? safeParse(rawBody) : undefined,
        rawBody,
      );
    }

    if (!response.body) {
      budget.cleanup();
      throw new APIResponseValidationError(`POST ${path} returned 200 with no response body`);
    }

    return new ChatStream(response.body, budget.cleanup, spec.strictSequence ?? true);
  }

  /**
   * Confirm the configured credential is accepted, cheaply.
   *
   * Calls `GET /api/me/scopes` and reports `true` on success, `false` on a 401.
   * Every other failure throws, because "the gateway is down" and "your key is
   * wrong" are different answers, and collapsing them into `false` is how a
   * service ends up telling a user to rotate a key that was fine.
   */
  async verifyCredential(options: { signal?: AbortSignal } = {}): Promise<boolean> {
    if (!this.isAuthenticated) {
      throw new EventiumConfigError(
        `No credential configured: pass apiKey or set ${ENV_API_KEY}`,
      );
    }
    try {
      await this.request({ method: 'GET', path: '/api/me/scopes', signal: options.signal });
    } catch (error) {
      if (error instanceof AuthenticationError) return false;
      throw error;
    }
    return true;
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
