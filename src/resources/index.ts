/**
 * Resource namespaces.
 *
 * One class per published API family. Each method maps to exactly one
 * operation in the pinned contract, named after what the operation does rather
 * than after its HTTP verb, and with the same name as its Python counterpart
 * in camelCase.
 *
 * Families the published contract does not describe are **absent** rather than
 * stubbed. `docs/API-SUPPORT-MATRIX.md` in the Python SDK records every one of
 * them with the evidence for why, and that document governs both languages.
 */

import type { Eventium } from '../client.js';
import type {
  ApiKey,
  ApiKeyCreateParams,
  CapabilityDocument,
  ChatStreamParams,
  CreatedApiKey,
  DependencyHealth,
  DocumentIngestParams,
  DocumentIngestReceipt,
  EventiumObject,
  Health,
  MarketplaceListing,
  McpInstallParams,
  McpInvokeParams,
  McpTool,
  PublicConfig,
  RequestOptions,
  Scope,
  SkillInstallParams,
  Thread,
  ThreadCreateParams,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointCreateParams,
  WebhookEndpointUpdateParams,
  WebhookEventType,
  WebhookTestParams,
  WebhookTestResult,
} from '../types.js';
import type { ChatStream } from '../streaming.js';
import {
  chatStreamBody,
  documentsIngestBody,
  fillPath,
  pageItems,
  PATHS,
  requireMapping,
  requireText,
  stringList,
  threadCreateBody,
  webhookEndpointCreateBody,
  webhookEndpointUpdateBody,
} from './shared.js';

abstract class Resource {
  constructor(protected readonly client: Eventium) {}
}

/** Gateway liveness. Both operations are unauthenticated. */
export class HealthResource extends Resource {
  /** `GET /api/health` — gateway liveness and deployed commit. */
  async check(options: RequestOptions = {}): Promise<Health> {
    return this.client.request<Health>({ method: 'GET', path: PATHS.health, ...options });
  }

  /**
   * `GET /api/health/deps` — per-dependency health.
   *
   * A dependency reported unhealthy here is why an otherwise valid call may
   * answer 503; check this before concluding a credential is at fault.
   */
  async dependencies(options: RequestOptions = {}): Promise<DependencyHealth> {
    return this.client.request<DependencyHealth>({
      method: 'GET',
      path: PATHS.healthDeps,
      ...options,
    });
  }
}

/** Unauthenticated service metadata. */
export class PlatformResource extends Resource {
  /**
   * `GET /api/public-config` — feature flags and service URLs.
   *
   * Includes `mcp_url`, the hosted MCP endpoint an MCP client connects to.
   * Reading it from here rather than hard-coding it means a redeployment
   * cannot leave an integration pointed at the wrong host.
   */
  async config(options: RequestOptions = {}): Promise<PublicConfig> {
    return this.client.request<PublicConfig>({
      method: 'GET',
      path: PATHS.publicConfig,
      ...options,
    });
  }
}

/** The calling identity: what it can reach, and what it may do there. */
export class MeResource extends Resource {
  /**
   * `GET /api/me/scopes` — the contexts this credential can address.
   *
   * This is the SDK's project-discovery operation. Eventium's published
   * contract has no `/projects` collection; the addressable workspace, project
   * and channel contexts are what this returns.
   */
  async scopes(options: RequestOptions = {}): Promise<Scope[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.meScopes,
      ...options,
    });
    return pageItems<Scope>(payload);
  }

  /**
   * `GET /api/me/capabilities` — one CapabilityDocumentV1.
   *
   * Answers 404 for a scope the credential does not own, and 503 when the
   * entitlement authority is unreachable — it fails closed rather than
   * reporting an empty capability set, so do not read a 503 as "no access".
   */
  async capabilities(
    params: { workspaceId?: string } & RequestOptions = {},
  ): Promise<CapabilityDocument> {
    const { workspaceId, ...options } = params;
    return this.client.request<CapabilityDocument>({
      method: 'GET',
      path: PATHS.meCapabilities,
      query: workspaceId === undefined
        ? undefined
        : { workspace_id: requireText(workspaceId, 'workspaceId') },
      ...options,
    });
  }
}

/** Manage the credentials this identity uses for server-to-server calls. */
export class ApiKeysResource extends Resource {
  /** `GET /api/api-keys` — metadata for every key. No secrets. */
  async list(options: RequestOptions = {}): Promise<ApiKey[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.apiKeys,
      ...options,
    });
    return pageItems<ApiKey>(payload);
  }

  /**
   * `POST /api/api-keys` — mint a key.
   *
   * The secret is in the response and nowhere else; store it before the value
   * goes out of scope, and do not log the object.
   *
   * Answers 403 when the plan does not permit another key.
   */
  async create(params: ApiKeyCreateParams & RequestOptions): Promise<CreatedApiKey> {
    const { name, scopes, extra, ...options } = params;
    const body: Record<string, unknown> = { name: requireText(name, 'name') };
    const resolved = stringList(scopes, 'scopes');
    if (resolved.length > 0) body.scopes = resolved;
    return this.client.request<CreatedApiKey>({
      method: 'POST',
      path: PATHS.apiKeys,
      body: { ...body, ...extra },
      ...options,
    });
  }

  /** `DELETE /api/api-keys/{key_id}` — revoke a key immediately. */
  async delete(keyId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.client.request({
      method: 'DELETE',
      path: fillPath(PATHS.apiKeyItem, { key_id: keyId }),
      ...options,
    });
  }
}

/** Delivery destinations. */
export class WebhookEndpointsResource extends Resource {
  /** `GET /api/webhooks/endpoints` */
  async list(options: RequestOptions = {}): Promise<WebhookEndpoint[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.webhookEndpoints,
      ...options,
    });
    return pageItems<WebhookEndpoint>(payload);
  }

  /**
   * `POST /api/webhooks/endpoints` — register a destination.
   *
   * Refuses a plaintext `http://` destination outside localhost: a delivery
   * carries tenant data and its signature.
   */
  async create(params: WebhookEndpointCreateParams & RequestOptions): Promise<WebhookEndpoint> {
    const { url, events, description, extra, ...options } = params;
    return this.client.request<WebhookEndpoint>({
      method: 'POST',
      path: PATHS.webhookEndpoints,
      body: webhookEndpointCreateBody({ url, events, description, extra }),
      ...options,
    });
  }

  /** `PATCH /api/webhooks/endpoints/{endpoint_id}` */
  async update(
    endpointId: string,
    params: WebhookEndpointUpdateParams & RequestOptions = {},
  ): Promise<WebhookEndpoint> {
    const { url, events, active, extra, ...options } = params;
    return this.client.request<WebhookEndpoint>({
      method: 'PATCH',
      path: fillPath(PATHS.webhookEndpointItem, { endpoint_id: endpointId }),
      body: webhookEndpointUpdateBody({ url, events, active, extra }),
      ...options,
    });
  }

  /**
   * `DELETE /api/webhooks/endpoints/{endpoint_id}`
   *
   * `hard: true` requests permanent removal rather than deactivation. It
   * defaults to false because the soft form is reversible and the contract
   * offers no way back from the hard one.
   */
  async delete(
    endpointId: string,
    params: { hard?: boolean } & RequestOptions = {},
  ): Promise<unknown> {
    const { hard, ...options } = params;
    return this.client.request({
      method: 'DELETE',
      path: fillPath(PATHS.webhookEndpointItem, { endpoint_id: endpointId }),
      query: hard ? { hard: 'true' } : undefined,
      ...options,
    });
  }
}

/** Event subscriptions, deliveries and the test emitter. */
export class WebhooksResource extends Resource {
  readonly endpoints: WebhookEndpointsResource;

  constructor(client: Eventium) {
    super(client);
    this.endpoints = new WebhookEndpointsResource(client);
  }

  /** `GET /api/webhooks/events` — the subscribable event catalogue. */
  async eventTypes(options: RequestOptions = {}): Promise<WebhookEventType[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.webhookEvents,
      ...options,
    });
    return pageItems<WebhookEventType | string>(payload).map((entry) =>
      typeof entry === 'string' ? { type: entry } : entry,
    );
  }

  /**
   * `GET /api/webhooks/deliveries` — recent delivery attempts.
   *
   * `limit` is the only paging control in the published contract; there is no
   * cursor, so this returns one page.
   */
  async deliveries(
    params: { limit?: number } & RequestOptions = {},
  ): Promise<WebhookDelivery[]> {
    const { limit, ...options } = params;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new TypeError('limit must be an integer >= 1');
    }
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.webhookDeliveries,
      query: limit === undefined ? undefined : { limit },
      ...options,
    });
    return pageItems<WebhookDelivery>(payload);
  }

  /**
   * `POST /api/webhooks/test` — queue a test delivery.
   *
   * Use it to exercise a receiver's signature verification against a real
   * signed payload rather than a hand-built one.
   */
  async sendTest(params: WebhookTestParams & RequestOptions = {}): Promise<WebhookTestResult> {
    const { eventType, data, endpointId, ...options } = params;
    const body: Record<string, unknown> = {
      event_type: requireText(eventType ?? 'webhook.test', 'eventType'),
    };
    if (data !== undefined) body.data = { ...data };
    if (endpointId !== undefined) body.endpoint_id = requireText(endpointId, 'endpointId');
    return this.client.request<WebhookTestResult>({
      method: 'POST',
      path: PATHS.webhookTest,
      body,
      ...options,
    });
  }
}

/** Conversation threads. */
export class ChatThreadsResource extends Resource {
  /** `GET /api/chat/threads` — threads owned by this identity. */
  async list(options: RequestOptions = {}): Promise<Thread[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.chatThreads,
      ...options,
    });
    return pageItems<Thread>(payload);
  }

  /**
   * `POST /api/chat/threads` — create a thread (201).
   *
   * `clientThreadId` is minted for you when omitted. Re-sending the same value
   * returns the existing thread rather than creating a second one, which is
   * what makes a retried create safe.
   */
  async create(params: ThreadCreateParams & RequestOptions = {}): Promise<Thread> {
    const { mode, clientThreadId, title, workspaceId, projectId, channelId, extra, ...options } =
      params;
    return this.client.request<Thread>({
      method: 'POST',
      path: PATHS.chatThreads,
      body: threadCreateBody({
        mode,
        clientThreadId,
        title,
        workspaceId,
        projectId,
        channelId,
        extra,
      }),
      ...options,
    });
  }
}

/** Atlas-backed chat: threads, and the streamed turn. */
export class ChatResource extends Resource {
  readonly threads: ChatThreadsResource;

  constructor(client: Eventium) {
    super(client);
    this.threads = new ChatThreadsResource(client);
  }

  /**
   * `POST /api/chat/stream` — run a turn, streaming NDJSON events.
   *
   * ```ts
   * const stream = await client.chat.stream({ message: 'Hello' });
   * for await (const event of stream) process.stdout.write(deltaText(event));
   * ```
   *
   * Breaking out of the loop closes the body, which cancels the turn. Pass
   * `lastEventId: stream.lastEventId` to resume rather than re-run.
   */
  async stream(params: ChatStreamParams): Promise<ChatStream> {
    const { message, threadId, workspaceId, projectId, channelId, extra, ...rest } = params;
    return this.client.streamNdjson(PATHS.chatStream, {
      body: chatStreamBody({ message, threadId, workspaceId, projectId, channelId, extra }),
      lastEventId: rest.lastEventId,
      requestId: rest.requestId,
      signal: rest.signal,
    });
  }
}

/** The hosted MCP tool catalogue, as the REST gateway exposes it. */
export class McpToolsResource extends Resource {
  /** `GET /api/mcp/tools` — tools available to this identity. */
  async list(options: RequestOptions = {}): Promise<McpTool[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.mcpTools,
      ...options,
    });
    return pageItems<McpTool>(payload);
  }

  /** `POST /api/mcp/tools/install` */
  async install(params: McpInstallParams & RequestOptions): Promise<unknown> {
    const { tool, scope, extra, ...options } = params;
    const body: Record<string, unknown> = { tool: requireText(tool, 'tool') };
    if (scope !== undefined) body.scope = requireText(scope, 'scope');
    return this.client.request({
      method: 'POST',
      path: PATHS.mcpToolsInstall,
      body: { ...body, ...extra },
      ...options,
    });
  }

  /**
   * `POST /api/mcp/tools/invoke` — invoke a tool over REST.
   *
   * This is the gateway's REST façade, not an MCP protocol session. To speak
   * MCP, point an MCP client at `mcp_url` from `client.platform.config()`.
   */
  async invoke(params: McpInvokeParams & RequestOptions): Promise<EventiumObject> {
    const { tool, arguments: args, extra, ...options } = params;
    const body: Record<string, unknown> = { tool: requireText(tool, 'tool') };
    if (args !== undefined) body.arguments = { ...args };
    return this.client.request<EventiumObject>({
      method: 'POST',
      path: PATHS.mcpToolsInvoke,
      body: { ...body, ...extra },
      ...options,
    });
  }
}

export class McpResource extends Resource {
  readonly tools: McpToolsResource;

  constructor(client: Eventium) {
    super(client);
    this.tools = new McpToolsResource(client);
  }
}

/** Installable skills. */
export class SkillsResource extends Resource {
  /**
   * `GET /api/skills`
   *
   * The contract describes the response as an open object, so the decoded body
   * is returned unchanged rather than forced into a shape this SDK would be
   * guessing at.
   */
  async list(options: RequestOptions = {}): Promise<EventiumObject> {
    return this.client.request<EventiumObject>({
      method: 'GET',
      path: PATHS.skills,
      ...options,
    });
  }

  /** `POST /api/skills/install` */
  async install(params: SkillInstallParams & RequestOptions): Promise<unknown> {
    const { skill, scope, extra, ...options } = params;
    const body: Record<string, unknown> = { skill: requireText(skill, 'skill') };
    if (scope !== undefined) body.scope = requireText(scope, 'scope');
    return this.client.request({
      method: 'POST',
      path: PATHS.skillsInstall,
      body: { ...body, ...extra },
      ...options,
    });
  }
}

/** Exchange listings: discovery, publication and installation. */
export class MarketplaceResource extends Resource {
  /** `GET /api/marketplace/listings` — visible versioned listings. */
  async listListings(options: RequestOptions = {}): Promise<MarketplaceListing[]> {
    const payload = await this.client.request({
      method: 'GET',
      path: PATHS.marketplaceListings,
      ...options,
    });
    return pageItems<MarketplaceListing>(payload);
  }

  /**
   * `POST /api/marketplace/listings` — publish a listing (201).
   *
   * The contract publishes no request schema, so the object is forwarded
   * unchanged. Field names come from the Exchange documentation, not from
   * this SDK.
   */
  async createListing(
    listing: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<MarketplaceListing> {
    return this.client.request<MarketplaceListing>({
      method: 'POST',
      path: PATHS.marketplaceListings,
      body: requireMapping(listing, 'listing'),
      ...options,
    });
  }

  /**
   * `POST /api/marketplace/listings/{listing_id}/install`
   *
   * Answers 403 `SUBSCRIPTION_REQUIRED` while the commercial gate is closed;
   * that is an entitlement decision, not a client error.
   */
  async install(
    listingId: string,
    params: { options?: Record<string, unknown> } & RequestOptions = {},
  ): Promise<unknown> {
    const { options: installOptions, ...requestOptions } = params;
    return this.client.request({
      method: 'POST',
      path: fillPath(PATHS.marketplaceInstall, { listing_id: listingId }),
      body: installOptions ? { ...installOptions } : undefined,
      ...requestOptions,
    });
  }
}

/** Document intake into Atlas memory. */
export class DocumentsResource extends Resource {
  /**
   * `POST /api/documents/ingest` — queue intake (202).
   *
   * Pass exactly one of `content` or `url`. A 202 means queued, not ingested:
   * poll the surface that owns the result rather than assuming the document is
   * retrievable when this resolves.
   */
  async ingest(params: DocumentIngestParams & RequestOptions): Promise<DocumentIngestReceipt> {
    const { content, url, title, workspaceId, projectId, extra, ...options } = params;
    return this.client.request<DocumentIngestReceipt>({
      method: 'POST',
      path: PATHS.documentsIngest,
      body: documentsIngestBody({ content, url, title, workspaceId, projectId, extra }),
      ...options,
    });
  }
}

/** Media upload initiation. */
export class MediaResource extends Resource {
  /**
   * `POST /api/media/uploads/init` — begin an upload.
   *
   * Returns the gateway's private media runtime DTO, forwarded unchanged: the
   * contract documents the response as an exact DTO without a named schema, so
   * typing it here would be inventing field names.
   */
  async initUpload(
    descriptor: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<EventiumObject> {
    return this.client.request<EventiumObject>({
      method: 'POST',
      path: PATHS.mediaUploadsInit,
      body: requireMapping(descriptor, 'descriptor'),
      ...options,
    });
  }
}

/** Per-workspace agent and memory selection. */
export class WorkspacesResource extends Resource {
  /** `POST /api/workspaces/{workspace_id}/agent-selection` */
  async selectAgent(
    workspaceId: string,
    selection: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.client.request({
      method: 'POST',
      path: fillPath(PATHS.workspaceAgentSelection, { workspace_id: workspaceId }),
      body: requireMapping(selection, 'selection'),
      ...options,
    });
  }

  /**
   * `POST /api/workspaces/{workspace_id}/memory-selection`
   *
   * Selects which Atlas memory the workspace reads and writes. It changes
   * which memory authority answers, and never bypasses the required memory broker.
   */
  async selectMemory(
    workspaceId: string,
    selection: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.client.request({
      method: 'POST',
      path: fillPath(PATHS.workspaceMemorySelection, { workspace_id: workspaceId }),
      body: requireMapping(selection, 'selection'),
      ...options,
    });
  }
}
