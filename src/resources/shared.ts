/**
 * Paths, validators and body builders shared by every resource.
 *
 * The path table is the same shape as the Python SDK's `PATHS`, and
 * `test/contract.test.ts` asserts every entry exists in the pinned OpenAPI
 * document — so a typo or an operation that was never published cannot reach
 * a release in either language.
 *
 * Client-side validation is kept to what is cheap and certain: a required
 * argument that is empty, an enum the contract closes, a path segment that
 * would change which resource is addressed. Anything the server decides —
 * entitlement, quota, whether a workspace exists — is left to the server,
 * because a client that guesses at those will eventually refuse a call the
 * server would have allowed.
 */

import type { StreamMode, ThreadMode } from '../types.js';

/** Every path this SDK calls, named once. */
export const PATHS = {
  health: '/api/health',
  healthDeps: '/api/health/deps',
  publicConfig: '/api/public-config',
  authSession: '/api/auth/session',
  authLogout: '/api/auth/logout',
  meScopes: '/api/me/scopes',
  meCapabilities: '/api/me/capabilities',
  apiKeys: '/api/api-keys',
  apiKeyItem: '/api/api-keys/{key_id}',
  chatThreads: '/api/chat/threads',
  chatStream: '/api/chat/stream',
  webhookEvents: '/api/webhooks/events',
  webhookEndpoints: '/api/webhooks/endpoints',
  webhookEndpointItem: '/api/webhooks/endpoints/{endpoint_id}',
  webhookDeliveries: '/api/webhooks/deliveries',
  webhookTest: '/api/webhooks/test',
  mcpTools: '/api/mcp/tools',
  mcpToolsInstall: '/api/mcp/tools/install',
  mcpToolsInvoke: '/api/mcp/tools/invoke',
  skills: '/api/skills',
  skillsInstall: '/api/skills/install',
  marketplaceListings: '/api/marketplace/listings',
  marketplaceInstall: '/api/marketplace/listings/{listing_id}/install',
  documentsIngest: '/api/documents/ingest',
  mediaUploadsInit: '/api/media/uploads/init',
  workspaceAgentSelection: '/api/workspaces/{workspace_id}/agent-selection',
  workspaceMemorySelection: '/api/workspaces/{workspace_id}/memory-selection',
  devAgentModels: '/api/dev/agent/models',
  devAgentTurn: '/api/dev/agent/turn',
  developerMcpTestCatalog: '/api/developer/mcp-test/catalog',
} as const satisfies Record<string, string>;

export const THREAD_MODES: ReadonlySet<string> = new Set(['single', 'multi']);

/**
 * The `mode` enum of `POST /api/chat/stream`.
 *
 * A DIFFERENT closed set from {@link THREAD_MODES} above, which belongs to
 * thread creation. Conflating the two sends `'single'` to an operation that
 * accepts none of it, so they are named separately rather than shared.
 */
export const STREAM_MODES: ReadonlySet<string> = new Set(['auto', 'write', 'rule']);

/**
 * The server's own bound on `message.content`, imported as a number rather
 * than guessed.
 *
 * The gateway applies `_clean_text(..., maximum=10_000, required=True)` to
 * `message.content`, which **trims first** and then refuses anything longer
 * than this or empty after trimming. Checking it here turns a wasted round
 * trip into a local error; the trim is replicated so the length this SDK
 * measures is the length the server measures. A client that checked the
 * untrimmed length would refuse a message the server would have accepted.
 */
export const MESSAGE_CONTENT_MAX = 10_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Return `value` as a non-empty string, or throw.
 *
 * Thrown locally rather than sent, because an empty required field is always
 * the caller's bug, and a round trip to learn that wastes a request and, on a
 * rate-limited key, part of a budget.
 */
export function requireText(value: unknown, name: string): string {
  if (value === undefined || value === null) {
    throw new TypeError(`${name} is required`);
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    // Stringifying an arbitrary object yields "[object Object]", which makes
    // the message useless at exactly the moment the caller needs it.
    throw new TypeError(`${name} must be a string, received ${typeof value}`);
  }
  const text = String(value).trim();
  if (!text) throw new TypeError(`${name} must not be empty`);
  return text;
}

export function requireUuid(value: unknown, name: string): string {
  const text = requireText(value, name);
  if (!UUID_PATTERN.test(text)) {
    throw new TypeError(`${name} must be a UUID, received ${JSON.stringify(text.slice(0, 64))}`);
  }
  return text;
}

/**
 * Percent-encode one path segment.
 *
 * A raw identifier interpolated into a path lets `../` or a `?` change which
 * operation is called. Encoding keeps the request pointed at the resource the
 * caller named; `encodeURIComponent` escapes `/` and `?` too.
 */
export function pathSegment(value: unknown, name: string): string {
  return encodeURIComponent(requireText(value, name));
}

/**
 * Return `value` trimmed, non-empty, and within the server's content bound.
 *
 * Trims before measuring because the gateway does, so a message of 10,000
 * characters plus trailing whitespace is accepted here exactly as it is
 * accepted there.
 */
export function requireContent(value: unknown, name: string): string {
  const text = requireText(value, name);
  if (text.length > MESSAGE_CONTENT_MAX) {
    throw new TypeError(
      `${name} exceeds ${MESSAGE_CONTENT_MAX} characters (received ${text.length})`,
    );
  }
  return text;
}

/** Fill a templated path, encoding each value. */
export function fillPath(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) =>
    pathSegment(values[key], key),
  );
}

/**
 * Mint an RFC-4122 version 4 UUID.
 *
 * The one generator in this package. Extracted 2026-12-11 so that
 * `client_thread_id`, `client_request_id` and `Idempotency-Key` cannot drift
 * apart in their fallback behaviour — three copies of the byte code below
 * would be three chances to reintroduce the Node-18 bug described inside it.
 */
export function randomUuid(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(bytes);
  } else {
    // The comment that used to sit here claimed "Node 18 and every browser
    // that supports fetch also support getRandomValues", and then called
    // cryptoObj.getRandomValues WITHOUT the `?.` used one line above. On
    // Node 18 globalThis.crypto is undefined -- Web Crypto became a global
    // in Node 19 -- so this threw
    //   TypeError: Cannot read properties of undefined (reading 'getRandomValues')
    // on a runtime package.json declares support for (engines >=18.0.0).
    //
    // This value is a DEDUP KEY, not a secret: the gateway stores it as the
    // thread's source_id so that re-sending it returns the existing thread.
    // Where no CSPRNG is reachable a non-cryptographic source is therefore
    // acceptable; the result is still RFC-4122 v4 shaped with 122 random bits.
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Mint a `client_thread_id`.
 *
 * `POST /api/chat/threads` requires one, and the gateway stores it as the
 * thread's `source_id`, so re-sending the same value returns the existing
 * thread instead of creating a duplicate. That is what makes thread creation
 * naturally idempotent, and why it is caller-supplied rather than generated
 * server-side.
 */
export function newClientThreadId(): string {
  return randomUuid();
}

/**
 * Mint a `client_request_id` for one streamed turn.
 *
 * This is the turn's DURABLE EXECUTION IDENTITY, not a trace id. The gateway
 * uses it to decide whether an arriving request starts a new turn or reconnects
 * to one already running, so a reconnect carrying an unknown value makes the
 * server dispatch a SECOND execution instead of re-attaching to the first — a
 * silent duplicate run rather than a visible error. Mint it once per logical
 * turn and re-send the same value when resuming.
 */
export function newClientRequestId(): string {
  return randomUuid();
}

/**
 * Mint an `Idempotency-Key`.
 *
 * WHY THE TRANSPORT SENDS ONE ON EVERY NON-SAFE REQUEST, rather than on the
 * five operations the contract names. The contract UNDERSTATES the
 * requirement: the gateway's `IdempotencyService.claim()` defaults to
 * `required=True` and is called from ~50 non-test call sites, exactly one of
 * which passes `required=False`, while the published document declares the
 * header required on five operations. So a client that implements the contract
 * perfectly still omits the header wherever those two sets differ, and would
 * break again the day the server adds another. Measured 2026-12-11:
 * `POST /api/chat/threads` without it answers
 * `422 VALIDATION_FAILED, details.field = "Idempotency-Key"`; with it, 201.
 *
 * The product's own web client reaches the same conclusion independently and
 * does not consult the contract at all — it sets the header on every
 * non-GET/HEAD request. This SDK follows that.
 *
 * WHAT A MINTED KEY DOES AND DOES NOT BUY, because the comfortable reading is
 * wrong. It makes the SDK's OWN retries safe: `buildHeaders` runs once per
 * logical call and the same `Headers` object is reused for every attempt, so a
 * retried write is deduplicated server-side rather than applied twice. It does
 * NOT make a retry safe across process boundaries — a key the caller never saw
 * cannot be deliberately re-sent — so a caller who needs that must pass their
 * own. It also deliberately does NOT make a POST eligible for automatic retry;
 * see `shouldRetryStatus` in `../config.js` for why.
 */
export function newIdempotencyKey(): string {
  return randomUuid();
}

/**
 * Unwrap the `{ schema_version, thread }` envelope `POST /api/chat/threads`
 * actually returns.
 *
 * MEASURED IN THE GATEWAY SOURCE, not inferred: the handler ends
 * `response_body = {"schema_version": "1.0", "thread": _thread_public(thread)}`
 * and the published contract declares **no schema at all** for the 201 -- only
 * the description "ThreadV1" -- so the contract cannot tell you this and a
 * reader of it alone would get it wrong. The same envelope is returned by the
 * thread PATCH and branch handlers.
 *
 * Reading `id` off the OUTER object therefore yields `undefined` from a
 * perfectly successful create. Nothing throws, so nothing reports it: the
 * caller gets a thread with no id and discovers it one call later. Java and
 * kotlin both shipped exactly that.
 *
 * The flat shape is accepted too, because several of this repository's own
 * fixtures return it and a caller may have unwrapped already. Preferring the
 * envelope when `thread` is an object is unambiguous: the real response has no
 * top-level `id` to compete with it.
 */
export function unwrapThread(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return {};
  const record = payload as Record<string, unknown>;
  const nested = record.thread;
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return record;
}

/**
 * Read a thread's id, whatever the gateway named it and however it wrapped it.
 *
 * `Thread` declares BOTH `id` and `thread_id` as optional, because the
 * deployed gateway is not uniform about which it returns and neither is
 * guaranteed by the published schema. That made the corrected
 * create-then-stream flow awkward to write: `thread.id` is `string |
 * undefined`, and `chat.stream` now requires a `string`.
 *
 * The tempting fix is a non-null assertion at the call site. That hides the
 * non-uniformity and turns a missing id into `undefined` arriving at the
 * server, so this throws instead, naming what was actually received.
 *
 * It also unwraps the `{ schema_version, thread }` envelope, so it still works
 * when handed a raw response body rather than the value `create()` returns.
 */
export function threadIdOf(thread: {
  id?: string;
  thread_id?: string;
  thread?: unknown;
}): string {
  const record = unwrapThread(thread);
  const found = record.id ?? record.thread_id;
  if (typeof found !== 'string' || !found.trim()) {
    throw new TypeError(
      'the thread response carried neither id nor thread_id; cannot start a turn ' +
        'against it. A successful create returns { schema_version, thread }, so a ' +
        'caller reading id off the outer object sees undefined.',
    );
  }
  return requireText(found, 'thread.id');
}

export function stringList(values: unknown, name: string): string[] {
  if (values === undefined || values === null) return [];
  if (typeof values === 'string') {
    throw new TypeError(`${name} must be an array of strings, not a single string`);
  }
  if (!Array.isArray(values)) throw new TypeError(`${name} must be an array of strings`);
  return values.map((value, index) => requireText(value, `${name}[${index}]`));
}

/**
 * A non-empty mapping, forwarded unchanged.
 *
 * Used where the contract publishes no request schema. Refusing an empty body
 * is the one rule that is safe to apply without one; inventing field names is
 * not.
 */
export function requireMapping(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be a non-empty object`);
  }
  const record = { ...(value as Record<string, unknown>) };
  if (Object.keys(record).length === 0) {
    throw new TypeError(`${name} must be a non-empty object`);
  }
  return record;
}

/**
 * Read a page response's collection, whatever the gateway named it.
 *
 * The published contract describes these as "page" responses without naming
 * the collection key for every one of them, and the deployed gateway is not
 * uniform (`threads` here, `items` there). Trying each known key is honest
 * about that; picking one and getting it wrong would return an empty array
 * from a non-empty response.
 *
 * New keys are APPENDED, never inserted: for a response carrying two of
 * them, precedence is observable behaviour, so inserting one would silently
 * change which collection an existing caller receives.
 *
 * `keys` was missing until 2026-11-12 (SDK-DEFECT-01), which is exactly the
 * failure the paragraph above warns about: `apiKeys.list()` returned `[]`
 * from a good response. The guard against a repeat is not vigilance but
 * contract.test.ts, which derives the required set from the pinned contract
 * rather than trusting this list to be complete.
 */
export function pageItems<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (typeof payload !== 'object' || payload === null) return [];
  const record = payload as Record<string, unknown>;
  for (const key of [
    'items',
    'data',
    'results',
    'threads',
    'scopes',
    'tools',
    'skills',
    'endpoints',
    'deliveries',
    'events',
    'listings',
    'keys',
    // APPENDED 2026-12-02 with the 37/42 re-pin. Found by contract.test.ts's
    // contract-DERIVED check, independently of the Python SDK's identical
    // guard finding the identical pair -- two languages, two derivations,
    // one defect. Without these, developer.mcpTestCatalog() and
    // devAgent.models() each return [] from a perfectly good 200, which is
    // exactly the shape of SDK-DEFECT-01.
    'api_key_scopes', // DeveloperMcpTestCatalog.api_key_scopes
    'models', // GET /api/dev/agent/models -> { models: [...] }
    // APPENDED 2026-12-10 with the 2026-12-09.3 re-pin, by the same
    // contract-DERIVED check that found the pair above. CapabilityDocumentV1
    // grew these two, so GET /api/me/capabilities returned [] from a 200 --
    // a caller cannot tell "no overlays" from "the SDK did not look", which
    // is why a silent empty is worse than an error.
    //
    // The pair above was filed as a stale test literal and nearly deferred.
    // It is not: a test that HARDCODES an expected value goes stale when the
    // world moves, while one that DERIVES its expectation from the contract
    // reports a real divergence. Both live in this file and fail identically,
    // and only one of them is noise.
    'access_overlays', // CapabilityDocumentV1.access_overlays
    'privileged_grants', // CapabilityDocumentV1.privileged_grants
  ]) {
    const value = record[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

export function threadCreateBody(params: {
  mode?: ThreadMode;
  clientThreadId?: string;
  title?: string;
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const mode = params.mode ?? 'single';
  if (!THREAD_MODES.has(mode)) {
    throw new TypeError(
      `mode must be one of ${[...THREAD_MODES].sort().join(', ')}, received ${JSON.stringify(mode)}`,
    );
  }
  // schema_version is pinned by the contract and is not a caller argument:
  // letting callers set it would let them send a version this SDK has not
  // been tested against.
  const body: Record<string, unknown> = {
    schema_version: '1.0',
    client_thread_id: requireUuid(params.clientThreadId ?? newClientThreadId(), 'clientThreadId'),
    mode,
  };
  if (params.title !== undefined) body.title = String(params.title);
  if (params.workspaceId !== undefined) {
    body.workspace_id = requireUuid(params.workspaceId, 'workspaceId');
  }
  if (params.projectId !== undefined) body.project_id = requireUuid(params.projectId, 'projectId');
  if (params.channelId !== undefined) body.channel_id = requireUuid(params.channelId, 'channelId');
  return { ...body, ...params.extra };
}

/**
 * Build the `POST /api/chat/stream` body.
 *
 * REWRITTEN 2026-12-11 because every release through 0.1.2 built a body this
 * operation rejects outright. The old body was `{ message: '<text>' }` plus an
 * optional `thread_id`; the gateway answers `422 VALIDATION_FAILED` with
 * `"message must be an object."` and, once that is fixed, names each further
 * missing field in turn. Walked against production, the real required set is
 * `schema_version`, `thread_id`, `client_request_id`, `message` (an object
 * whose `id` is a UUID) and `mode` — at which point the request passes
 * validation and reaches the application. **None of this was caught by the
 * offline suite, because the test gateway accepted whatever shape the SDK
 * sent.** The body is the subject of a test now, not an assumption.
 *
 * `message` accepts a plain string, which is what every documented example
 * passes, and wraps it as `{ id: <uuid>, content: <text> }`. An object is
 * accepted too and is validated rather than trusted: its `id` must be a UUID
 * and is minted when absent. `message.id` is required by the server but is
 * **not surfaced at the top level of the published schema**, so a reader of
 * the contract alone would not know to send it.
 *
 * `threadId` is REQUIRED and has no default. It was optional here, which made
 * the one-argument call printed in our own README construct a request that
 * cannot succeed. Throwing in the client turns a confusing 422 from the
 * gateway into a sentence naming the missing argument.
 *
 * `workspaceId`, `projectId` and `channelId` are NOT in the contract's schema
 * for this operation — they belong to thread creation. They are still accepted
 * and forwarded unchanged, because they were already being sent and removing
 * them would break a caller for no measured gain. They are deliberately not
 * described as contract fields.
 */
export function chatStreamBody(params: {
  message: string | Record<string, unknown>;
  threadId: string;
  mode?: StreamMode;
  clientRequestId?: string;
  messageId?: string;
  attachmentIds?: string[];
  context?: Record<string, unknown>;
  rule?: Record<string, unknown>;
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const mode = params.mode ?? 'auto';
  if (!STREAM_MODES.has(mode)) {
    throw new TypeError(
      `mode must be one of ${[...STREAM_MODES].sort().join(', ')}, received ${JSON.stringify(mode)}`,
    );
  }

  let messageObject: Record<string, unknown>;
  if (typeof params.message === 'object' && params.message !== null) {
    messageObject = { ...params.message };
    const suppliedId = messageObject.id ?? params.messageId;
    messageObject.id = requireUuid(suppliedId ?? randomUuid(), 'message.id');
    // Only a string counts as content. Accepting anything truthy would let an
    // object through and send `"[object Object]"` as the turn's text, which
    // the gateway has no reason to refuse and no way to answer usefully.
    const field = (['content', 'text'] as const).find((name) => {
      const value = messageObject[name];
      return typeof value === 'string' && value.trim() !== '';
    });
    if (!field) throw new TypeError('message must carry non-empty content');
    messageObject[field] = requireContent(messageObject[field], `message.${field}`);
  } else {
    messageObject = {
      id: requireUuid(params.messageId ?? randomUuid(), 'message.id'),
      content: requireContent(params.message, 'message'),
    };
  }

  // schema_version is pinned by the contract and is not a caller argument.
  const body: Record<string, unknown> = {
    schema_version: '1.0',
    thread_id: requireUuid(params.threadId, 'threadId'),
    client_request_id: requireUuid(
      params.clientRequestId ?? newClientRequestId(),
      'clientRequestId',
    ),
    message: messageObject,
    mode,
  };

  if (params.attachmentIds !== undefined) {
    body.attachment_ids = params.attachmentIds.map((value, index) =>
      requireUuid(value, `attachmentIds[${index}]`),
    );
  }
  if (params.context !== undefined) body.context = { ...params.context };
  if (params.rule !== undefined) body.rule = { ...params.rule };
  if (params.workspaceId !== undefined) {
    body.workspace_id = requireUuid(params.workspaceId, 'workspaceId');
  }
  if (params.projectId !== undefined) body.project_id = requireUuid(params.projectId, 'projectId');
  if (params.channelId !== undefined) body.channel_id = requireUuid(params.channelId, 'channelId');
  return { ...body, ...params.extra };
}

export function webhookEndpointCreateBody(params: {
  url: string;
  events: string[];
  description?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const destination = requireText(params.url, 'url');
  if (!/^https?:\/\//i.test(destination)) {
    throw new TypeError(`url must be an http(s) URL, received ${JSON.stringify(destination)}`);
  }
  if (/^http:\/\//i.test(destination)) {
    const host = new URL(destination).hostname.toLowerCase();
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
      throw new TypeError(
        `Refusing to register a plaintext http:// webhook destination (${host}): ` +
          'deliveries carry tenant data and a signature. Use https://, or a ' +
          'localhost receiver for development.',
      );
    }
  }
  const events = stringList(params.events, 'events');
  if (events.length === 0) {
    throw new TypeError(
      'events must name at least one event type; list the available types ' +
        'with client.webhooks.eventTypes()',
    );
  }
  const body: Record<string, unknown> = { url: destination, events };
  if (params.description !== undefined) body.description = String(params.description);
  return { ...body, ...params.extra };
}

export function webhookEndpointUpdateBody(params: {
  url?: string;
  events?: string[];
  active?: boolean;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (params.url !== undefined) body.url = requireText(params.url, 'url');
  if (params.events !== undefined) body.events = stringList(params.events, 'events');
  if (params.active !== undefined) body.active = Boolean(params.active);
  const merged = { ...body, ...params.extra };
  if (Object.keys(merged).length === 0) {
    // A PATCH with {} spends a request to change nothing, and is almost
    // always a caller passing an argument that was undefined by accident.
    throw new TypeError('Supply at least one of url, events or active to update an endpoint');
  }
  return merged;
}

export function documentsIngestBody(params: {
  content?: string;
  url?: string;
  title?: string;
  workspaceId?: string;
  projectId?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const hasContent = params.content !== undefined;
  const hasUrl = params.url !== undefined;
  if (hasContent === hasUrl) {
    // Sending both leaves it to the server to pick, and which one it picks is
    // not in the contract.
    throw new TypeError('Pass exactly one of content or url');
  }
  const body: Record<string, unknown> = {};
  if (hasContent) body.content = requireText(params.content, 'content');
  if (hasUrl) body.url = requireText(params.url, 'url');
  if (params.title !== undefined) body.title = String(params.title);
  if (params.workspaceId !== undefined) {
    body.workspace_id = requireUuid(params.workspaceId, 'workspaceId');
  }
  if (params.projectId !== undefined) body.project_id = requireUuid(params.projectId, 'projectId');
  return { ...body, ...params.extra };
}
