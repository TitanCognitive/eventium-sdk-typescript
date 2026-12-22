/**
 * Configuration resolution, the retry policy, and the browser-safety rule.
 *
 * Everything here is transport-free so the same decisions apply whether the
 * client runs on Node, Deno, Bun, a browser or an edge runtime.
 */

import { EventiumConfigError, RETRYABLE_STATUSES, type APIStatusError } from './errors.js';
import { mask } from './redaction.js';

export const DEFAULT_BASE_URL = 'https://api.eventium.ai';

export const ENV_API_KEY = 'EVENTIUM_API_KEY';
export const ENV_BEARER_TOKEN = 'EVENTIUM_BEARER_TOKEN';
export const ENV_BASE_URL = 'EVENTIUM_BASE_URL';

/**
 * Methods that may be replayed without the server observing a second effect.
 * A retry of anything else needs separate justification — see
 * {@link shouldRetryStatus}.
 */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Hosts for which a plaintext `http://` base URL is accepted. */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

/** Per-phase timeouts, in milliseconds. */
export interface TimeoutOptions {
  /** Whole-request budget, including connect and body. Default 60 000. */
  request?: number;
  /** Budget for a streaming response to stay open. Default 300 000. */
  stream?: number;
}

export interface ResolvedTimeout {
  request: number;
  stream: number;
}

/**
 * Bounded retries with exponential backoff and full jitter.
 *
 * Full jitter (`sleep = random() * ceiling`) rather than equal jitter: with
 * many clients retrying the same outage, the uniform draw is what actually
 * spreads the second wave out instead of merely blurring it.
 */
export interface RetryOptions {
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /**
   * A server `Retry-After` longer than this is treated as "do not retry
   * within this call" rather than silently blocking the caller.
   */
  maxRetryAfterMs?: number;
}

export interface ResolvedRetry {
  maxRetries: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxRetryAfterMs: number;
}

export interface EventiumOptions {
  /** API key. Falls back to `EVENTIUM_API_KEY`. Sent as `X-Api-Key`. */
  apiKey?: string;
  /** User bearer token. Falls back to `EVENTIUM_BEARER_TOKEN`. */
  bearerToken?: string;
  /** Gateway base URL. Falls back to `EVENTIUM_BASE_URL`, then production. */
  baseUrl?: string;
  timeout?: number | TimeoutOptions;
  maxRetries?: number;
  retry?: RetryOptions;
  defaultHeaders?: Record<string, string>;
  /** Off by default; a cross-origin hop is never followed regardless. */
  followRedirects?: boolean;
  /** Replaces `globalThis.fetch`, for a proxy, an interceptor or a test. */
  fetch?: typeof fetch;
  /**
   * Send cookies with each request. For a browser app talking to **your own**
   * server, which holds the Eventium credential — see
   * {@link dangerouslyAllowBrowser}.
   */
  credentials?: RequestCredentials;
  /**
   * Permit a credential in a browser. Almost always wrong: a key in a browser
   * bundle is a public key. See the note on {@link assertBrowserSafe}.
   */
  dangerouslyAllowBrowser?: boolean;
  /** An environment map, for tests. Defaults to `process.env` when present. */
  env?: Record<string, string | undefined>;
}

export interface ResolvedOptions {
  baseUrl: string;
  apiKey?: string;
  bearerToken?: string;
  timeout: ResolvedTimeout;
  retry: ResolvedRetry;
  defaultHeaders: Record<string, string>;
  followRedirects: boolean;
  fetch: typeof fetch;
  credentials?: RequestCredentials;
  userAgent: string;
}

function clean(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text || undefined;
}

function defaultEnv(): Record<string, string | undefined> {
  const candidate = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return candidate?.env ?? {};
}

/**
 * True when running somewhere a bundle is served to an end user.
 *
 * Checked by feature rather than by user agent: a `window` with a `document`
 * is the thing that makes a credential public, whoever is rendering it.
 */
export function isBrowserLike(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown; Deno?: unknown };
  if (g.Deno) return false;
  return typeof g.window !== 'undefined' && typeof g.document !== 'undefined';
}

/**
 * Refuse to hold an Eventium credential in a browser.
 *
 * Anything in a browser bundle is readable by anyone who loads the page, so a
 * developer API key shipped to a browser is a published key — scoped or not.
 * Browser applications call **their own** server, which holds the credential
 * and forwards only what that user may do.
 *
 * `dangerouslyAllowBrowser: true` exists for a trusted internal tool behind
 * your own auth, and for nothing else. The name is the warning.
 */
export function assertBrowserSafe(hasCredential: boolean, allow: boolean | undefined): void {
  if (!hasCredential || allow || !isBrowserLike()) return;
  throw new EventiumConfigError(
    'Refusing to use an Eventium API key in a browser: anything in a browser ' +
      'bundle is readable by anyone who loads the page, so the key would be ' +
      'public. Call your own server instead and keep the credential there. ' +
      'For a browser app, construct the client with `baseUrl` pointing at ' +
      'your server and `credentials: "include"`, and no key. If this really ' +
      'is a trusted internal tool behind your own auth, pass ' +
      '`dangerouslyAllowBrowser: true`.',
  );
}

function resolveTimeout(value: number | TimeoutOptions | undefined): ResolvedTimeout {
  if (value === undefined) return { request: 60_000, stream: 300_000 };
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new EventiumConfigError('timeout must be a positive number of milliseconds');
    }
    return { request: value, stream: Math.max(value, 300_000) };
  }
  const request = value.request ?? 60_000;
  const stream = value.stream ?? 300_000;
  for (const [name, millis] of [
    ['request', request],
    ['stream', stream],
  ] as const) {
    if (!Number.isFinite(millis) || millis <= 0) {
      throw new EventiumConfigError(`timeout.${name} must be a positive number of milliseconds`);
    }
  }
  return { request, stream };
}

function resolveRetry(
  maxRetries: number | undefined,
  retry: RetryOptions | undefined,
): ResolvedRetry {
  if (maxRetries !== undefined && retry !== undefined) {
    throw new EventiumConfigError('Pass either maxRetries or retry, not both');
  }
  const resolved: ResolvedRetry = {
    maxRetries: retry?.maxRetries ?? maxRetries ?? 2,
    initialBackoffMs: retry?.initialBackoffMs ?? 500,
    maxBackoffMs: retry?.maxBackoffMs ?? 8_000,
    maxRetryAfterMs: retry?.maxRetryAfterMs ?? 30_000,
  };
  if (!Number.isInteger(resolved.maxRetries) || resolved.maxRetries < 0) {
    throw new EventiumConfigError('maxRetries must be an integer >= 0');
  }
  if (resolved.initialBackoffMs <= 0 || resolved.maxBackoffMs <= 0) {
    throw new EventiumConfigError('backoff values must be greater than 0');
  }
  return resolved;
}

function normaliseBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new EventiumConfigError(`baseUrl must be an absolute http(s) URL, received ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EventiumConfigError(`baseUrl must be an http(s) URL, received ${value}`);
  }
  if (parsed.search || parsed.hash) {
    throw new EventiumConfigError('baseUrl must not carry a query string or fragment');
  }
  return value.replace(/\/+$/, '');
}

function assertTransportIsSafe(baseUrl: string, hasCredential: boolean): void {
  const parsed = new URL(baseUrl);
  if (parsed.protocol === 'https:' || !hasCredential) return;
  if (LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) return;
  throw new EventiumConfigError(
    `Refusing to send an Eventium credential over plaintext http:// to ` +
      `${parsed.hostname}. Use https://, or point baseUrl at localhost for a ` +
      `local gateway.`,
  );
}

export function userAgent(version: string): string {
  const g = globalThis as {
    process?: { versions?: { node?: string } };
    Deno?: { version?: { deno?: string } };
    Bun?: { version?: string };
  };
  let runtime = 'unknown';
  if (g.Deno?.version?.deno) runtime = `deno ${g.Deno.version.deno}`;
  else if (g.Bun?.version) runtime = `bun ${g.Bun.version}`;
  else if (g.process?.versions?.node) runtime = `node ${g.process.versions.node}`;
  else if (isBrowserLike()) runtime = 'browser';
  return `eventium-js/${version} (${runtime})`;
}

export function resolveOptions(options: EventiumOptions, version: string): ResolvedOptions {
  const env = options.env ?? defaultEnv();

  const apiKey = clean(options.apiKey) ?? clean(env[ENV_API_KEY]);
  const bearerToken = clean(options.bearerToken) ?? clean(env[ENV_BEARER_TOKEN]);
  if (apiKey && bearerToken) {
    throw new EventiumConfigError(
      'Pass either apiKey or bearerToken, not both: the gateway accepts one ' +
        'credential per request, and sending two makes which one authorised ' +
        'the call unanswerable from the client side.',
    );
  }

  const baseUrl = normaliseBaseUrl(
    clean(options.baseUrl) ?? clean(env[ENV_BASE_URL]) ?? DEFAULT_BASE_URL,
  );
  const hasCredential = Boolean(apiKey ?? bearerToken);
  assertTransportIsSafe(baseUrl, hasCredential);
  assertBrowserSafe(hasCredential, options.dangerouslyAllowBrowser);

  const defaultHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.defaultHeaders ?? {})) {
    const lowered = name.toLowerCase();
    if (lowered === 'x-api-key' || lowered === 'authorization') {
      throw new EventiumConfigError(
        'Set the credential with apiKey or bearerToken, not through ' +
          'defaultHeaders: a credential passed as a header bypasses redaction ' +
          'and the transport-safety check.',
      );
    }
    defaultHeaders[name] = String(value);
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new EventiumConfigError(
      'No fetch implementation is available. Node 18 or newer provides one; ' +
        'on an older runtime, pass `fetch` explicitly.',
    );
  }

  return {
    baseUrl,
    apiKey,
    bearerToken,
    timeout: resolveTimeout(options.timeout),
    retry: resolveRetry(options.maxRetries, options.retry),
    defaultHeaders,
    followRedirects: Boolean(options.followRedirects),
    fetch: fetchImpl,
    credentials: options.credentials,
    userAgent: userAgent(version),
  };
}

/** A redaction-safe description of resolved options, for logs and errors. */
export function describeOptions(options: ResolvedOptions): Record<string, unknown> {
  return {
    baseUrl: options.baseUrl,
    apiKey: options.apiKey ? mask(options.apiKey) : undefined,
    bearerToken: options.bearerToken ? mask(options.bearerToken) : undefined,
    timeout: options.timeout,
    retry: options.retry,
    followRedirects: options.followRedirects,
  };
}

/** How long to wait before the given 0-based retry index, in milliseconds. */
export function backoffMs(
  retry: ResolvedRetry,
  attempt: number,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined) {
    const millis = retryAfterSeconds * 1000;
    if (millis <= retry.maxRetryAfterMs) return millis;
  }
  const ceiling = Math.min(retry.maxBackoffMs, retry.initialBackoffMs * 2 ** attempt);
  return Math.random() * ceiling;
}

/**
 * Whether a failed request may be sent again.
 *
 * Three independent grounds, any one of which is enough: the method is safe,
 * so a replay cannot create a second effect; the server set `retryable: true`
 * in its own envelope, being the only party that knows whether its handler had
 * an effect before it failed; or **the caller supplied** an idempotency key.
 *
 * Absent all three, a 503 on a POST is *not* retried: the request may well
 * have been applied, and a silent duplicate is worse than a visible error.
 *
 * THE WORD "CALLER" IS LOAD-BEARING, and this is the one thing to preserve if
 * this function is ever touched. Since 0.1.3 the transport sends an
 * `Idempotency-Key` on EVERY non-safe request, minting one when the caller
 * passed none — the gateway requires the header far more widely than the
 * contract declares it. If a MINTED key satisfied the third ground, the SDK
 * would begin automatically retrying POSTs on every path, including the ~25
 * where there is no evidence the server holds a claim to deduplicate against.
 * A retry there is a genuine duplicate write, not a safe replay.
 *
 * So eligibility stays keyed on a key the caller chose (or on the server's own
 * `retryable: true`), never on the presence of the header. `Eventium.request`
 * passes `spec.idempotencyKey` — the caller's value — and the minted key never
 * leaves `buildHeaders`. The observable retry behaviour of this SDK is
 * unchanged by the header work; only the header changed.
 */
export function shouldRetryStatus(
  error: APIStatusError,
  method: string,
  idempotencyKey?: string,
): boolean {
  if (!RETRYABLE_STATUSES.has(error.status) && !error.retryableStated) return false;
  if (!error.retryable) return false;
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  if (error.retryableStated) return true;
  return Boolean(idempotencyKey);
}

/**
 * Whether a transport failure may be retried.
 *
 * A connection failure or timeout does not say whether the server received and
 * acted on the request, so the same rule applies minus the server's own
 * statement, which by definition never arrived.
 *
 * `idempotencyKey` here is the CALLER's, for the reason set out on
 * {@link shouldRetryStatus}: the transport now always sends the header, and a
 * minted key must not widen what gets replayed.
 */
export function shouldRetryConnection(method: string, idempotencyKey?: string): boolean {
  return SAFE_METHODS.has(method.toUpperCase()) || Boolean(idempotencyKey);
}

/**
 * Whether a redirect may be followed while still carrying credentials.
 *
 * A cross-origin redirect is never followed with the credential attached,
 * because the destination is chosen by the response, not by the caller — that
 * is how an API key ends up in someone else's access log.
 */
export function redirectIsSafe(origin: string, location: string): { allowed: boolean; reason: string } {
  let target: URL;
  try {
    target = new URL(location, origin);
  } catch {
    return { allowed: false, reason: `unparseable Location ${JSON.stringify(location)}` };
  }
  const source = new URL(origin);
  if (target.origin === source.origin) {
    return { allowed: true, reason: 'same-origin redirect' };
  }
  return { allowed: false, reason: `cross-origin redirect to ${target.origin}` };
}
