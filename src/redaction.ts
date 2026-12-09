/**
 * Secret redaction for logs, string conversions and error text.
 *
 * A secret is redacted *by where it appears*, not by trying to recognise it:
 * an allow-list of header and body field names is a fixed, auditable set,
 * whereas a pattern that tries to spot "things that look like keys" fails open
 * the first time a format changes.
 *
 * The one pattern-based function is {@link mask}, used only on values already
 * known to be credentials. It keeps a short prefix so two different keys stay
 * distinguishable in a log without either being usable.
 *
 * The name lists here are deliberately identical to the Python SDK's, so a
 * value redacted in one language is redacted in the other.
 */

export const REDACTED = '[REDACTED]';

/** Header names whose value is a credential. Compared lower-case. */
export const SECRET_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-sandbox-secret',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'proxy-authorization',
]);

/** Body keys whose value is a credential or a bearer-equivalent. */
export const SECRET_BODY_KEYS: ReadonlySet<string> = new Set([
  'key',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'signing_secret',
  'password',
  'new_password',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'authorization',
  'session',
]);

/**
 * Render a known credential as a short, non-reusable fingerprint.
 *
 * `evk_live_abcdef…` becomes `evk_...[redacted, len=24]`. The length is kept
 * because "the key I configured is 0 characters long" is the single most
 * common cause of a 401, and it cannot be read off a fully blanked value.
 */
export function mask(value: unknown, keep = 4): string {
  if (value === null || value === undefined) return REDACTED;
  // A non-primitive is rendered by its type name rather than stringified. It
  // discloses nothing either way, but "[object Object]" in a log reads like a
  // bug, and a credential is never an object in the first place.
  const text =
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : `[${typeof value}]`;
  if (!text) return '[empty]';
  const prefix = text.length > keep ? text.slice(0, keep) : '';
  return prefix
    ? `${prefix}...[redacted, len=${text.length}]`
    : `[redacted, len=${text.length}]`;
}

/** Copy `headers` with every credential-bearing value replaced. */
export function redactHeaders(headers: Record<string, unknown> | Headers): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, name) => {
      out[name] = SECRET_HEADERS.has(name.toLowerCase()) ? mask(value) : String(value);
    });
    return out;
  }
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SECRET_HEADERS.has(name.toLowerCase()) ? mask(value) : String(value);
  }
  return out;
}

/**
 * Recursively copy `value` with credential-bearing fields replaced.
 *
 * Depth is bounded so a self-referential structure cannot turn a log call into
 * a hang, and the bound is reported rather than silently truncating.
 */
export function redactBody(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated: nesting depth]';
  if (Array.isArray(value)) return value.map((item) => redactBody(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_BODY_KEYS.has(key.toLowerCase()) ? mask(item) : redactBody(item, depth + 1);
    }
    return out;
  }
  return value;
}
