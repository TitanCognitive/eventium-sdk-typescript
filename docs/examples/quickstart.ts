/**
 * Quickstart: authenticate, confirm the credential, read the gateway state.
 *
 * ```bash
 * npm install @eventium/sdk
 * export EVENTIUM_API_KEY=evk_...
 * node --experimental-strip-types quickstart.ts
 * ```
 *
 * Every example here exports `run(client)` so the test suite can execute it.
 * `test/examples.test.ts` runs all of them, which is why these cannot drift
 * from the library.
 */

import { Eventium, isHealthy } from '@eventium/sdk';

export interface QuickstartResult {
  healthy: boolean;
  authenticated: boolean;
  scopes: number;
}

export async function run(client: Eventium): Promise<QuickstartResult> {
  // /api/health is unauthenticated: it answers even when a key is wrong,
  // which makes it the right first call when something is not working.
  const health = await client.health.check();
  console.log('gateway healthy:', isHealthy(health), 'build:', health.commit_sha);

  if (!client.isAuthenticated) {
    console.log('no credential configured; only public operations are available');
    return { healthy: isHealthy(health), authenticated: false, scopes: 0 };
  }

  // One cheap authenticated call. False means a genuine 401; anything else
  // throws, so an outage is never reported as a bad key.
  if (!(await client.verifyCredential())) {
    throw new Error('the configured Eventium API key was rejected');
  }

  const scopes = await client.me.scopes();
  console.log('addressable scopes:', scopes.length);
  for (const scope of scopes) console.log(' -', scope.kind, scope.id, scope.name);

  return { healthy: isHealthy(health), authenticated: true, scopes: scopes.length };
}

export async function main(): Promise<void> {
  // The constructor reads EVENTIUM_API_KEY when apiKey is omitted.
  const client = new Eventium();
  await run(client);
}
