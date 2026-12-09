/**
 * Handling every failure class the gateway produces.
 *
 * The rule: branch on `error.code`, never on `error.message`. Prose changes
 * between releases and is not part of any contract; the code is.
 *
 * The second rule, and the one that is easy to get wrong: a 503 from Eventium
 * is not automatically transient. The gateway uses it both for ordinary
 * unavailability *and* for fail-closed dependency gates — a missing
 * plan-limits row answers 503 and will answer 503 forever.
 * `error.retryableStated` tells you whether the server made a statement about
 * it or the SDK inferred one from the status code.
 */

import {
  APIAbortError,
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  Eventium,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ServiceUnavailableError,
  UnprocessableEntityError,
} from '@eventium/sdk';

export type Action =
  | 'fix-credential'
  | 'upgrade-plan'
  | 'widen-key-scope'
  | 'check-membership'
  | 'check-identifier'
  | 'reconcile-state'
  | 'fix-request'
  | 'back-off'
  | 'escalate-dependency-gate'
  | 'retry-later'
  | 'retry-or-raise-timeout'
  | 'check-network'
  | 'cancelled'
  | 'inspect';

/** Map a failure to the action a caller should take. */
export function classify(error: unknown): Action {
  if (error instanceof AuthenticationError) return 'fix-credential';
  if (error instanceof PermissionDeniedError) {
    // Three different causes, distinguished by code, not by status: a narrow
    // key scope, a project the caller is not in, or a plan gate.
    if (error.code === 'SUBSCRIPTION_REQUIRED') return 'upgrade-plan';
    if (error.capability) return 'widen-key-scope';
    return 'check-membership';
  }
  if (error instanceof NotFoundError) return 'check-identifier';
  if (error instanceof ConflictError) return 'reconcile-state';
  if (error instanceof BadRequestError || error instanceof UnprocessableEntityError) {
    return 'fix-request';
  }
  if (error instanceof RateLimitError) return 'back-off';
  if (error instanceof ServiceUnavailableError) {
    // The distinction that matters.
    if (error.retryableStated && !error.retryable) return 'escalate-dependency-gate';
    return 'retry-later';
  }
  if (error instanceof ServerError) return 'retry-later';
  if (error instanceof APIAbortError) return 'cancelled';
  if (error instanceof APITimeoutError) return 'retry-or-raise-timeout';
  if (error instanceof APIConnectionError) return 'check-network';
  if (error instanceof APIStatusError) return 'inspect';
  throw error;
}

export async function run(client: Eventium): Promise<{ ingest: Action | 'ok' }> {
  try {
    await client.documents.ingest({ content: 'Helios ships in March' });
    return { ingest: 'ok' };
  } catch (error) {
    if (error instanceof APIStatusError) {
      console.error('ingest failed:', {
        status: error.status,
        code: error.code,
        retryable: error.retryable,
        stated: error.retryableStated,
        // requestId is what Eventium support needs to find the call. Log it.
        requestId: error.requestId,
      });
    }
    return { ingest: classify(error) };
  }
}

export async function main(): Promise<void> {
  const client = new Eventium();
  console.log(await run(client));
}
