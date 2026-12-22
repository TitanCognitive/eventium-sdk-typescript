/**
 * `@eventium/sdk` — the official TypeScript/JavaScript client for the
 * Eventium API.
 *
 * ```ts
 * import { Eventium } from '@eventium/sdk';
 *
 * const client = new Eventium({ apiKey: process.env.EVENTIUM_API_KEY });
 * const scopes = await client.me.scopes();
 * ```
 *
 * Every method maps to an operation in the **published Eventium developer
 * contract** at `https://api.eventium.ai/api/openapi.json`. A pinned copy of
 * the contract this release was built against ships inside the package;
 * {@link contractSnapshot} returns it.
 *
 * Operations the platform implements but does not publish are deliberately
 * absent. The support matrix in the Python SDK
 * (`sdk/python/docs/API-SUPPORT-MATRIX.md`) governs both languages and lists
 * every API family with its support status and the evidence behind it.
 *
 * Runtime support: Node 18+, Deno, Bun, Cloudflare Workers and other
 * `fetch`-based edge runtimes. Browser-capable, but **not** with a developer
 * API key — see {@link EventiumOptions.dangerouslyAllowBrowser}.
 */

export { Eventium, type Logger, type RequestSpec } from './client.js';

export {
  assertBrowserSafe,
  backoffMs,
  DEFAULT_BASE_URL,
  ENV_API_KEY,
  ENV_BASE_URL,
  ENV_BEARER_TOKEN,
  isBrowserLike,
  LOCAL_HOSTS,
  redirectIsSafe,
  SAFE_METHODS,
  shouldRetryConnection,
  shouldRetryStatus,
  userAgent,
  type EventiumOptions,
  type ResolvedOptions,
  type ResolvedRetry,
  type ResolvedTimeout,
  type RetryOptions,
  type TimeoutOptions,
} from './config.js';

export {
  APIAbortError,
  APIConnectionError,
  APIResponseValidationError,
  APIStatusError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  errorFromResponse,
  EventiumConfigError,
  EventiumError,
  NotFoundError,
  parseRetryAfter,
  PermissionDeniedError,
  RateLimitError,
  RETRYABLE_STATUSES,
  ServerError,
  ServiceUnavailableError,
  StreamError,
  UnexpectedRedirectError,
  UnprocessableEntityError,
  type APIStatusErrorInit,
} from './errors.js';

export { mask, redactBody, redactHeaders, REDACTED } from './redaction.js';

export {
  AgentStream,
  agentEventText,
  isTerminal as isTerminalAgentEvent,
  TERMINAL_AGENT_EVENTS,
  type AgentEvent,
} from './agentStream.js';
export { ChatStream } from './streaming.js';

export {
  allowsCapability,
  deltaText,
  isHealthy,
  TERMINAL_CHAT_EVENTS,
  type ApiKey,
  type ApiKeyCreateParams,
  type CapabilityDocument,
  type ChatEvent,
  type ChatEventType,
  type ChatStreamParams,
  type CreatedApiKey,
  type DependencyHealth,
  type DocumentIngestParams,
  type DocumentIngestReceipt,
  type EventiumObject,
  type Health,
  type MarketplaceListing,
  type McpInstallParams,
  type McpInvokeParams,
  type McpTool,
  type PublicConfig,
  type PublicConfig as EventiumPublicConfig,
  type RequestOptions,
  type Scope,
  type SkillInstallParams,
  type Thread,
  type ThreadCreateParams,
  type StreamMode,
  type ThreadMode,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEndpointCreateParams,
  type WebhookEndpointUpdateParams,
  type WebhookEventType,
  type WebhookTestParams,
  type WebhookTestResult,
} from './types.js';

export { contractSnapshot, contractVersion, type ContractDocument } from './contract.js';

export {
  newClientRequestId,
  newClientThreadId,
  newIdempotencyKey,
  pageItems,
  PATHS,
  randomUuid,
  STREAM_MODES,
  THREAD_MODES,
  threadIdOf,
  unwrapThread,
} from './resources/shared.js';

export {
  ApiKeysResource,
  ChatResource,
  ChatThreadsResource,
  DocumentsResource,
  HealthResource,
  MarketplaceResource,
  McpResource,
  McpToolsResource,
  MediaResource,
  MeResource,
  PlatformResource,
  SkillsResource,
  WebhookEndpointsResource,
  WebhooksResource,
  WorkspacesResource,
} from './resources/index.js';

export { VERSION } from './version.js';

// No default export, deliberately. A dual ESM/CJS package that has both a
// default and named exports forces CommonJS consumers to write
// `require('@eventium/sdk').default`, which is the sort of detail that makes
// a library feel broken. Named exports behave identically in both formats:
//
//   import { Eventium } from '@eventium/sdk';          // ESM
//   const { Eventium } = require('@eventium/sdk');     // CJS
