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

import type { ThreadMode } from '../types.js';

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
} as const satisfies Record<string, string>;

export const THREAD_MODES: ReadonlySet<string> = new Set(['single', 'multi']);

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

/** Fill a templated path, encoding each value. */
export function fillPath(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) =>
    pathSegment(values[key], key),
  );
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
  const cryptoObj = globalThis.crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  // Node 18 and every browser that supports fetch also support getRandomValues;
  // this path exists for an exotic runtime, and is still RFC-4122 v4.
  const bytes = new Uint8Array(16);
  cryptoObj.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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

export function chatStreamBody(params: {
  message: string;
  threadId?: string;
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = { message: requireText(params.message, 'message') };
  if (params.threadId !== undefined) body.thread_id = requireText(params.threadId, 'threadId');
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
