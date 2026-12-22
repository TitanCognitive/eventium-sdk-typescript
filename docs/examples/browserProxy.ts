/**
 * The only correct way to reach Eventium from a browser.
 *
 * An Eventium API key must never reach a browser bundle: anything in a bundle
 * is readable by anyone who loads the page, so the key would be published. The
 * SDK enforces that — constructing a client with a key in a browser throws —
 * so the shape below is not a style preference, it is the supported
 * architecture.
 *
 * Your server holds the credential; the browser holds a session with your app.
 */

import { Eventium, threadIdOf } from '@eventium/sdk';

// ---------------------------------------------------------------------------
// On your server. The credential lives here and nowhere else.
// ---------------------------------------------------------------------------

/** One client per process, not one per request: it pools connections. */
export const server = new Eventium({ apiKey: process.env.EVENTIUM_API_KEY });

export interface AppUser {
  id: string;
  /** The Eventium workspace THIS user may act in, from your own records. */
  workspaceId: string;
}

/**
 * Forward one chat turn on behalf of a signed-in user.
 *
 * The important line is `workspaceId: user.workspaceId`: the scope comes from
 * your server's record of who the user is, never from the request body. A
 * handler that forwards a client-supplied workspace id lets any user address
 * any workspace your key can reach — a tenant-isolation bug in your app
 * rather than in Eventium.
 */
export async function handleChat(
  user: AppUser,
  message: string,
  client: Eventium = server,
  thread?: string,
): Promise<ReadableStream<Uint8Array>> {
  // A turn happens inside a thread. A real proxy stores the thread id against
  // the conversation and passes it in; this example creates one per call so it
  // stays self-contained. What it must NOT do is take the thread id from the
  // browser unchecked -- that would let a caller address someone else's thread,
  // which is the same class of mistake as trusting a client-supplied scope.
  const threadId = thread ?? threadIdOf(await client.chat.threads.create());
  const stream = await client.chat.stream({
    message,
    threadId,
    workspaceId: user.workspaceId,
  });

  // Re-emit as NDJSON so the browser gets the same event shape, minus the
  // credential and minus any scope it could tamper with.
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      try {
        for await (const event of stream) {
          controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
        }
      } finally {
        controller.close();
      }
    },
  });
}

// ---------------------------------------------------------------------------
// In the browser. No key, and baseUrl points at your own server.
// ---------------------------------------------------------------------------

/**
 * A browser client for your API, which proxies to Eventium.
 *
 * `credentials: 'include'` sends your own session cookie. There is no
 * `apiKey`, which is what makes this safe — and what makes the constructor
 * accept it in a browser at all.
 */
export function browserClient(baseUrl = 'https://my-app.example.com/api/eventium'): Eventium {
  return new Eventium({ baseUrl, credentials: 'include' });
}

export async function run(client: Eventium): Promise<{ healthy: boolean; hasKey: boolean }> {
  const health = await client.health.check();
  return { healthy: Boolean(health.status ?? health.ok), hasKey: client.isAuthenticated };
}

export async function main(): Promise<void> {
  console.log(await run(browserClient()));
}
