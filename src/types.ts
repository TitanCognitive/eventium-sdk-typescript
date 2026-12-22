/**
 * Typed requests and responses.
 *
 * Response types are **open**: each extends {@link EventiumObject}, whose index
 * signature keeps a field this SDK release does not name reachable rather than
 * dropped. The contract marks several responses `additionalProperties: true`
 * and the gateway deploys continuously, so a closed type would turn a server
 * release into a compile error for fields the caller legitimately wants.
 *
 * Request types are **closed** where the contract publishes a schema, and
 * carry an `extra` escape hatch where it does not — so an undocumented field
 * is a deliberate act, not a typo that silently compiles.
 */

/** Any JSON object the gateway returns, with unknown fields preserved. */
export interface EventiumObject {
  [key: string]: unknown;
}

/** `GET /api/health` */
export interface Health extends EventiumObject {
  /** Both shapes occur across releases; {@link isHealthy} reads either. */
  status?: string | boolean;
  ok?: boolean;
  commit_sha?: string;
}

/**
 * Whether the gateway reported healthy.
 *
 * `/api/health` has answered both `{"status":"ok"}` and `{"ok":true}`, so both
 * are accepted; anything else reads as not healthy rather than being guessed
 * at.
 */
export function isHealthy(health: Health): boolean {
  if (typeof health.status === 'boolean') return health.status;
  if (typeof health.ok === 'boolean') return health.ok;
  const text = String(health.status ?? '').toLowerCase();
  return text === 'ok' || text === 'healthy' || text === 'pass' || text === 'up';
}

/** `GET /api/health/deps` — an open object by contract. */
export type DependencyHealth = EventiumObject;

/** `GET /api/public-config` */
export interface PublicConfig extends EventiumObject {
  mcp_url?: string;
  mcp_hub_url?: string;
  apex_public_url?: string;
  oauth_issuer_url?: string;
  // `feature_flags` is deliberately NOT declared. Removed before first
  // publication, 2026-12-04, as a release decision: eight of the nine flags
  // the server advertises appear in no conditional on the deployed pin, so a
  // typed accessor would make every key a contract we could not remove.
  //
  // Still reachable: `EventiumObject` declares `[key: string]: unknown` and
  // this interface extends it, so `config.feature_flags` resolves as `unknown`
  // and needs a cast -- reachable, obviously unsupported, exactly the friction
  // intended. Expose individual flags, typed, once they enforce something.
}

/**
 * One entry from `GET /api/me/scopes`.
 *
 * A "scope" here is an addressable context the credential may act in — a
 * workspace, a project or a channel — not an OAuth permission string.
 */
export interface Scope extends EventiumObject {
  id?: string;
  kind?: string;
  name?: string;
}

/** `GET /api/me/capabilities` — one CapabilityDocumentV1. */
export interface CapabilityDocument extends EventiumObject {
  schema_version?: string;
  capabilities?: Record<string, unknown>;
}

/**
 * Whether `capability` is present and truthy in the document.
 *
 * A capability the document does not mention reads as not granted. The server
 * enforces entitlement regardless; this is for branching in a client, never
 * for making an access decision of your own.
 */
export function allowsCapability(document: CapabilityDocument, capability: string): boolean {
  const value = document.capabilities?.[capability];
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return Boolean(record.granted ?? record.active ?? true);
  }
  return Boolean(value);
}

/** API key metadata. The secret is never present here. */
export interface ApiKey extends EventiumObject {
  id?: string;
  key_id?: string;
  name?: string;
  active?: boolean;
  created_at?: string;
  last_used_at?: string;
  scopes?: string[];
}

/**
 * `POST /api/api-keys` — the one response that carries a secret.
 *
 * `key` is returned once and never again. Store it before the value goes out
 * of scope, and do not log the object: use {@link mask} if you must print it.
 */
export interface CreatedApiKey extends EventiumObject {
  key?: string;
  id?: string;
  name?: string;
}

export interface ApiKeyCreateParams {
  name: string;
  scopes?: string[];
  extra?: Record<string, unknown>;
}

/** One entry from the webhook event catalogue. */
export interface WebhookEventType extends EventiumObject {
  type?: string;
  description?: string;
}

/** A registered delivery destination. */
export interface WebhookEndpoint extends EventiumObject {
  id?: string;
  endpoint_id?: string;
  url?: string;
  events?: string[];
  active?: boolean;
  created_at?: string;
}

export interface WebhookEndpointCreateParams {
  url: string;
  events: string[];
  description?: string;
  extra?: Record<string, unknown>;
}

export interface WebhookEndpointUpdateParams {
  url?: string;
  events?: string[];
  active?: boolean;
  extra?: Record<string, unknown>;
}

/** One delivery attempt record. */
export interface WebhookDelivery extends EventiumObject {
  id?: string;
  endpoint_id?: string;
  event_type?: string;
  status?: string;
  response_status?: number;
  created_at?: string;
}

export interface WebhookTestParams {
  eventType?: string;
  data?: Record<string, unknown>;
  endpointId?: string;
}

export interface WebhookTestResult extends EventiumObject {
  queued?: boolean;
  event_type?: string;
}

/** A normalised chat thread (ThreadV1). */
export interface Thread extends EventiumObject {
  id?: string;
  thread_id?: string;
  client_thread_id?: string;
  title?: string | null;
  mode?: ThreadMode;
  workspace_id?: string | null;
  project_id?: string | null;
  channel_id?: string | null;
  created_at?: string;
}

/** The contract closes this to exactly these two values. */
export type ThreadMode = 'single' | 'multi';

export interface ThreadCreateParams {
  mode?: ThreadMode;
  /**
   * Minted for you when omitted. Stored by the gateway as the thread's
   * `source_id`, so re-sending the same value returns the existing thread
   * instead of creating a second one — which is what makes a retried create
   * safe.
   */
  clientThreadId?: string;
  title?: string;
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  extra?: Record<string, unknown>;
}

/** The event types the chat stream contract defines. */
export type ChatEventType =
  | 'request.accepted'
  | 'atlas.evidence'
  | 'atlas.no_evidence'
  | 'atlas.write.acknowledged'
  | 'response.delta'
  | 'done'
  | 'error'
  | 'request.cancelled'
  | 'approval.required'
  | 'approval.decision_reserved'
  | 'approval.decision_recorded'
  | 'approval.approved'
  | 'approval.rejected'
  | 'approval.abandoned';

/** One `eventium.chat.event.v1` record from a streamed chat response. */
export interface ChatEvent extends EventiumObject {
  schema_version?: string;
  event_id?: string;
  request_id?: string;
  sequence?: number;
  /**
   * Open, but with the known types offered by autocomplete.
   *
   * `ChatEventType | string` would collapse to plain `string` and lose the
   * suggestions; `string & {}` keeps the literal union visible to the editor
   * while still accepting a type a future gateway adds.
   */
   
  type?: ChatEventType | (string & {});
  data?: Record<string, unknown>;
  occurred_at?: string;
}

/** Event types that end a stream. `done` is the only success terminal. */
export const TERMINAL_CHAT_EVENTS: ReadonlySet<string> = new Set([
  'done',
  'error',
  'request.cancelled',
]);

/** The incremental text of a `response.delta` event, else `''`. */
export function deltaText(event: ChatEvent): string {
  if (event.type !== 'response.delta') return '';
  const data = event.data ?? {};
  for (const key of ['delta', 'text', 'content'] as const) {
    const value = data[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

/**
 * The `mode` of a streamed turn.
 *
 * A different closed set from {@link ThreadMode}: `single`/`multi` belong to
 * thread creation and are refused here.
 */
export type StreamMode = 'auto' | 'write' | 'rule';

export interface ChatStreamParams {
  /**
   * The turn's message. A string is wrapped as `{ id, content }`; an object is
   * forwarded with its `id` validated as a UUID, or minted when absent.
   */
  message: string | Record<string, unknown>;
  /**
   * REQUIRED. A turn happens inside a thread — create one with
   * `client.chat.threads.create()` and pass its id. Optional through 0.1.2,
   * which made the documented one-argument call unable to succeed.
   */
  threadId: string;
  /** Defaults to `'auto'`. */
  mode?: StreamMode;
  /**
   * The turn's durable execution identity, minted when omitted.
   *
   * Re-send the SAME value to resume: an unknown value on reconnect makes the
   * server dispatch a second execution rather than re-attaching to the first,
   * which is a silent duplicate run rather than a visible error.
   */
  clientRequestId?: string;
  /** The `message.id`, minted when omitted. Must be a UUID. */
  messageId?: string;
  attachmentIds?: string[];
  context?: Record<string, unknown>;
  rule?: Record<string, unknown>;
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  /** Resume an interrupted stream instead of re-running the turn. */
  lastEventId?: string;
  requestId?: string;
  /** Overrides the key the transport would otherwise mint for this call. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  extra?: Record<string, unknown>;
}

/** One hosted MCP tool as the REST gateway lists it. */
export interface McpTool extends EventiumObject {
  name?: string;
  description?: string;
  installed?: boolean;
}

export interface McpInstallParams {
  tool: string;
  scope?: string;
  extra?: Record<string, unknown>;
}

export interface McpInvokeParams {
  tool: string;
  arguments?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export interface SkillInstallParams {
  skill: string;
  scope?: string;
  extra?: Record<string, unknown>;
}

/** One MarketplaceListingV1. */
export interface MarketplaceListing extends EventiumObject {
  id?: string;
  listing_id?: string;
  name?: string;
  version?: string;
}

/** `POST /api/documents/ingest` — exactly one source is required. */
export type DocumentIngestParams = {
  title?: string;
  workspaceId?: string;
  projectId?: string;
  extra?: Record<string, unknown>;
} & ({ content: string; url?: never } | { url: string; content?: never });

/** 202 — queued, not ingested. */
export interface DocumentIngestReceipt extends EventiumObject {
  job_id?: string;
  id?: string;
  status?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Sent as `X-Request-ID`; the gateway echoes it into error envelopes. */
  requestId?: string;
  /**
   * Sent as `Idempotency-Key`, and used by this SDK's retry decision. The
   * published contract does not yet define idempotent replay for these
   * operations, so treat it as belt-and-braces rather than a guarantee.
   */
  idempotencyKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}
