/**
 * Errors thrown by the Eventium SDK.
 *
 * The gateway speaks three error dialects, and a client that understands only
 * one reports the other two as "unknown error":
 *
 * 1. `eventium.error.v1` — the canonical envelope
 *    (`{ error: { schema_version, code, message, retryable, request_id, details } }`),
 *    emitted by application handlers.
 * 2. A flat `{ error: "Invalid API key" }`, emitted by the credential layer
 *    *before* a handler runs. Observed live on 2026-11-11 for every 401, and
 *    not described in the contract.
 * 3. The framework's own `{ code: 405, message: ... }` for a path the gateway
 *    does not route at all.
 *
 * {@link errorFromResponse} normalises all three, so `error.code` and
 * `error.retryable` mean the same thing wherever the failure came from —
 * and the same thing they mean in the Python SDK.
 */

/** Base class for every error this library throws. */
export class EventiumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    // Required for `instanceof` to survive compilation to ES5 targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The client was constructed with an unusable configuration.
 *
 * Thrown before any network call, so it never consumes a retry budget.
 */
export class EventiumConfigError extends EventiumError {}

/** The request never produced an HTTP response. */
export class APIConnectionError extends EventiumError {
  override readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.cause = options.cause;
  }
}

/** The request was aborted because a timeout elapsed. */
export class APITimeoutError extends APIConnectionError {}

/** The caller's `AbortSignal` fired. Distinct from a timeout on purpose. */
export class APIAbortError extends EventiumError {}

/** A 2xx response could not be parsed as the contract describes. */
export class APIResponseValidationError extends EventiumError {
  readonly body?: string;

  constructor(message: string, body?: string) {
    super(message);
    this.body = body;
  }
}

/**
 * A streaming response failed after the HTTP status was already 200.
 *
 * A stream carrying a terminal `error` event, or ending without the `done`
 * event the contract requires, is a failure even though the status line said
 * success.
 */
export class StreamError extends EventiumError {
  readonly code: string;
  readonly requestId: string;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      code?: string;
      requestId?: string;
      details?: Record<string, unknown>;
      retryable?: boolean;
    } = {},
  ) {
    super(message);
    this.code = options.code ?? '';
    this.requestId = options.requestId ?? '';
    this.details = options.details ?? {};
    this.retryable = options.retryable ?? false;
  }
}

export interface APIStatusErrorInit {
  status: number;
  code?: string;
  retryable?: boolean;
  retryableStated?: boolean;
  requestId?: string;
  details?: Record<string, unknown>;
  capability?: string;
  headers?: Record<string, string>;
  body?: string;
  retryAfter?: number;
}

/**
 * The gateway answered with a non-2xx status.
 *
 * `retryable` is the server's own flag when the response used the canonical
 * envelope, and this SDK's judgement from the status code otherwise.
 * `retryableStated` says which of the two you are reading — a distinction that
 * matters, because Eventium uses 503 for fail-closed dependency gates as well
 * as for ordinary unavailability, so a 503 is not automatically transient.
 */
export class APIStatusError extends EventiumError {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryableStated: boolean;
  readonly requestId: string;
  readonly details: Record<string, unknown>;
  readonly capability: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly retryAfter?: number;

  constructor(message: string, init: APIStatusErrorInit) {
    super(message);
    this.status = init.status;
    this.code = init.code || `HTTP_${init.status}`;
    this.retryable = init.retryable ?? false;
    this.retryableStated = init.retryableStated ?? false;
    this.requestId = init.requestId ?? '';
    this.details = init.details ?? {};
    this.capability = init.capability ?? '';
    this.headers = init.headers ?? {};
    this.body = init.body;
    this.retryAfter = init.retryAfter;
  }

  override toString(): string {
    const base = `[${this.status} ${this.code}] ${this.message}`;
    return this.requestId ? `${base} (request_id=${this.requestId})` : base;
  }
}

/** 400 — the request itself is wrong. */
export class BadRequestError extends APIStatusError {}

/** 401 — the credential is missing, malformed, expired or unknown. */
export class AuthenticationError extends APIStatusError {}

/**
 * 403 — the credential is valid but not entitled to this operation.
 *
 * Covers a key whose scopes do not cover the operation, a workspace or project
 * the caller is not a member of, and a plan-level entitlement gate. `code` and
 * `capability` distinguish them; branch on those, not on the message.
 */
export class PermissionDeniedError extends APIStatusError {}

/** 404 — no such resource, or none this credential may see. */
export class NotFoundError extends APIStatusError {}

/** 409 — the request conflicts with current state. */
export class ConflictError extends APIStatusError {}

/** 422 — well-formed but semantically rejected. */
export class UnprocessableEntityError extends APIStatusError {}

/** 429 — `retryAfter` carries the server's own wait, in seconds. */
export class RateLimitError extends APIStatusError {}

/** 5xx. */
export class ServerError extends APIStatusError {}

/**
 * 503 — the gateway is up but a dependency it needs is not.
 *
 * Trust `retryable` when `retryableStated` is true: Eventium answers 503 for
 * permanent fail-closed gates too, and retrying one forever is worse than
 * surfacing it.
 */
export class ServiceUnavailableError extends ServerError {}

/**
 * A 3xx the client did not follow.
 *
 * A redirect is never data, so returning its empty body would surface later
 * as an unrelated parse failure. This says what happened and where the
 * gateway wanted to send the request.
 */
export class UnexpectedRedirectError extends APIStatusError {}

/** Statuses treated as transient when the server says nothing either way. */
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  408, 425, 429, 500, 502, 503, 504,
]);

/**
 * A machine-readable error code, as distinct from a human sentence.
 *
 * The gateway's top-level `reason` field is OVERLOADED. Measured across the
 * backend it carries both machine codes (`atlas_entitlement_absent`,
 * `json_body_too_large`, `authority_revoked`) and prose (`Daily limit
 * reached`, `Heuristic fallback route.`, `trigger not matched`). Only the
 * first kind may be presented as `error.code`, which consumers branch on.
 *
 * This is the same distinction already enforced for the framework's numeric
 * `code`: a value being present in a code-shaped field does not make it a
 * code. Prose is preserved under `details.reason` instead of being discarded,
 * so nothing the server said is lost either way.
 */
const MACHINE_CODE = /^[a-z][a-z0-9_]*$/;

const BY_STATUS: Record<number, new (m: string, i: APIStatusErrorInit) => APIStatusError> = {
  400: BadRequestError,
  401: AuthenticationError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  422: UnprocessableEntityError,
  429: RateLimitError,
  503: ServiceUnavailableError,
};

function classFor(status: number): new (m: string, i: APIStatusErrorInit) => APIStatusError {
  const mapped = BY_STATUS[status];
  if (mapped) return mapped;
  if (status >= 300 && status < 400) return UnexpectedRedirectError;
  if (status >= 500 && status < 600) return ServerError;
  return APIStatusError;
}

/**
 * Parse `Retry-After`; delta-seconds only.
 *
 * The HTTP-date form is deliberately not honoured: acting on an absolute
 * timestamp means trusting the client clock, and a skewed clock turns a polite
 * wait into either a hot loop or a hang.
 */
export function parseRetryAfter(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(String(raw).trim());
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Build the right error for a non-2xx response. */
export function errorFromResponse(
  status: number,
  headers: Record<string, string>,
  payload: unknown,
  rawBody?: string,
): APIStatusError {
  let code = '';
  let message = '';
  let details: Record<string, unknown> = {};
  let capability = '';
  let requestId = headers['x-request-id'] ?? '';
  let retryable = RETRYABLE_STATUSES.has(status);
  let retryableStated = false;

  if (isRecord(payload)) {
    const err = payload.error;
    if (isRecord(err)) {
      // Canonical eventium.error.v1 envelope.
      code = typeof err.code === 'string' ? err.code : '';
      message = typeof err.message === 'string' ? err.message : '';
      if (typeof err.retryable === 'boolean') {
        retryable = err.retryable;
        retryableStated = true;
      }
      if (typeof err.request_id === 'string' && err.request_id) requestId = err.request_id;
      if (isRecord(err.details)) details = { ...err.details };
      if (typeof err.capability === 'string') capability = err.capability;
    } else if (typeof err === 'string') {
      // Credential-layer dialect.
      message = err;
    }
    if (!message) {
      for (const key of ['message', 'detail', 'error_description'] as const) {
        const value = payload[key];
        if (typeof value === 'string' && value) {
          message = value;
          break;
        }
      }
    }
    // The framework puts the numeric status in `code`; that is not a
    // machine-readable error code and must not be presented as one.
    if (!code && typeof payload.code === 'string' && payload.code) code = payload.code;
    // The FLAT dialect puts the machine-readable fields BESIDE `error` rather
    // than inside it, so a string `error` does not mean the response carried
    // no structure. `reason` is the gateway's other spelling of `code` — but
    // only when it holds a code; see MACHINE_CODE.
    if (typeof payload.reason === 'string' && payload.reason) {
      if (!code && MACHINE_CODE.test(payload.reason)) {
        code = payload.reason;
      } else {
        // Either `code` already won, or this reason is a human sentence. Keep
        // it rather than drop it: the server said it.
        details.reason ??= payload.reason;
      }
    }
    // A stated `retryable` must beat this client's own guess from the status,
    // wherever the server put it. Only the canonical envelope's nested copy
    // was read, so a flat `"retryable": false` on a 503 — a status this client
    // considers retryable — was silently inverted.
    if (!retryableStated && typeof payload.retryable === 'boolean') {
      retryable = payload.retryable;
      retryableStated = true;
    }
    if (typeof payload.detail === 'string' && payload.detail && payload.detail !== message) {
      details.detail ??= payload.detail;
    }
  }

  if (!message && status >= 300 && status < 400) {
    const location = headers.location ?? '(no Location)';
    message =
      `the gateway answered ${status} and this client does not follow that ` +
      `redirect; Location was ${JSON.stringify(location)}`;
    code ||= 'UNEXPECTED_REDIRECT';
  }
  if (!message) {
    message = (rawBody ?? '').trim().slice(0, 500) || `HTTP ${status}`;
  }

  const Ctor = classFor(status);
  return new Ctor(message, {
    status,
    code,
    retryable,
    retryableStated,
    requestId,
    details,
    capability,
    headers,
    body: rawBody,
    retryAfter: parseRetryAfter(headers['retry-after']),
  });
}
