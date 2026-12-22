# @eventium/sdk

The official TypeScript/JavaScript client for the
[Eventium API](https://api.eventium.ai).

```bash
npm install @eventium/sdk
```

```ts
import { Eventium } from '@eventium/sdk';

const client = new Eventium({ apiKey: process.env.EVENTIUM_API_KEY });

for (const scope of await client.me.scopes()) {
  console.log(scope.kind, scope.id, scope.name);
}
```

Node 18+, Deno, Bun, Cloudflare Workers and other `fetch`-based edge runtimes.
ESM and CommonJS. **Zero runtime dependencies** — it uses the platform's own
`fetch`, `ReadableStream` and `AbortController`.

---

## What this library covers

Every method maps to one operation in the **published Eventium developer
contract** — the document the gateway serves at
`https://api.eventium.ai/api/openapi.json`, generated from the running
service. This release implements all 39 published operations reachable with a
server-to-server credential.

Operations the platform implements but does not publish are **not** wrapped.
That is a deliberate boundary: an undocumented route has no compatibility
guarantee, and an SDK that called one would break its users on a deployment
they could not see. The support matrix at
`sdk/python/docs/API-SUPPORT-MATRIX.md` governs both SDKs and records every
API family — Nova, Orion, Forge, Apex, Pilot, Aurora, Exchange, Atlas, agents,
memory, projects, webhooks — with its status and the evidence behind it.

| Namespace | Methods |
|---|---|
| `client.health` | `check()`, `dependencies()` |
| `client.platform` | `config()` |
| `client.me` | `scopes()`, `capabilities()` |
| `client.apiKeys` | `list()`, `create()`, `delete()` |
| `client.webhooks` | `eventTypes()`, `deliveries()`, `sendTest()` |
| `client.webhooks.endpoints` | `list()`, `create()`, `update()`, `delete()` |
| `client.chat` | `stream()` |
| `client.chat.threads` | `list()`, `create()` |
| `client.mcp.tools` | `list()`, `install()`, `invoke()` |
| `client.skills` | `list()`, `install()` |
| `client.marketplace` | `listListings()`, `createListing()`, `install()` |
| `client.documents` | `ingest()` |
| `client.media` | `initUpload()` |
| `client.workspaces` | `selectAgent()`, `selectMemory()` |

The Python SDK has the same twelve namespaces with the same method names in
snake_case. A test compares the two path tables and fails if they diverge.

## Authentication

| Credential | How to pass it | Use for |
|---|---|---|
| **API key** | `new Eventium({ apiKey })` or `EVENTIUM_API_KEY` | Server-to-server. Sent as `X-Api-Key`. |
| **Bearer token** | `new Eventium({ bearerToken })` or `EVENTIUM_BEARER_TOKEN` | A caller that already holds a user session token. |

Pass one, never both — the gateway accepts one credential per request, and
sending two makes "which one authorised this call" unanswerable from the client
side, so the constructor refuses it.

```ts
const client = new Eventium();                 // reads EVENTIUM_API_KEY
if (!(await client.verifyCredential())) {      // false means a genuine 401
  throw new Error('key rejected');
}
```

`verifyCredential()` resolves `false` only for a real 401. Any other failure
throws, because "the gateway is down" and "your key is wrong" are different
answers, and collapsing them is how a service ends up telling a user to rotate
a key that was fine.

### Browsers: never ship a key

```ts
// Throws. Anything in a browser bundle is readable by anyone who loads the
// page, so this key would be published.
new Eventium({ apiKey: 'evk_...' });
```

Browser applications call **your own** server, which holds the credential:

```ts
// In the browser — no key, pointed at your API, sending your session cookie.
const client = new Eventium({
  baseUrl: 'https://my-app.example.com/api/eventium',
  credentials: 'include',
});
```

`docs/examples/browserProxy.ts` has the matching server side, including the
part that matters: the Eventium scope comes from your record of who the user
is, never from the request body.

### Project and scope discovery

The published contract has **no `/projects` collection**. The addressable
contexts a credential may act in — workspaces, projects, channels — come from
`client.me.scopes()`, and what it may do in one from
`client.me.capabilities()`.

```ts
import { allowsCapability } from '@eventium/sdk';

const scopes = await client.me.scopes();
const workspace = scopes.find((s) => s.kind === 'workspace');
const caps = await client.me.capabilities({ workspaceId: workspace?.id });
console.log(allowsCapability(caps, 'apex_workspace'));
```

A `/v1/projects` route does exist on the gateway and answers `401` rather than
`405`, so it is registered — but it is not in the published contract, so this
SDK does not call it.

## Errors

Every failure is a typed error. Branch on `error.code`, never on
`error.message`.

```ts
import {
  APIStatusError, AuthenticationError, PermissionDeniedError,
  RateLimitError, ServiceUnavailableError,
} from '@eventium/sdk';

try {
  await client.documents.ingest({ content: '...' });
} catch (error) {
  if (error instanceof AuthenticationError) {
    // 401: credential missing or invalid
  } else if (error instanceof PermissionDeniedError) {
    console.log(error.code, error.capability);     // scope, membership or plan
  } else if (error instanceof RateLimitError) {
    console.log(error.retryAfter);                 // the server's own wait
  } else if (error instanceof ServiceUnavailableError) {
    if (error.retryableStated && !error.retryable) {
      // A fail-closed gate, not an outage. Retrying will never help.
    }
  } else if (error instanceof APIStatusError) {
    console.log(error.status, error.code, error.requestId);
  }
}
```

`error.retryable` is the server's own flag when the response carried the
canonical `eventium.error.v1` envelope, and the SDK's judgement from the status
code otherwise. `error.retryableStated` tells you which you are reading — a
distinction that matters, because Eventium answers `503` for fail-closed
dependency gates as well as for ordinary unavailability.

`error.requestId` is what Eventium support needs to find your call.

The gateway actually speaks three error dialects: the documented envelope, a
flat `{ "error": "Invalid API key" }` from the credential layer, and the
framework's own routing error. All three are normalised to the same fields.

## Timeouts, retries and cancellation

```ts
const client = new Eventium({
  timeout: { request: 30_000, stream: 600_000 },
  retry: { maxRetries: 4, initialBackoffMs: 500, maxBackoffMs: 10_000 },
});
```

Defaults: 60s per request, 300s for a stream; two retries with exponential
backoff and full jitter, honouring `Retry-After`.

A **non-idempotent** request is retried only when the server said
`retryable: true`, or when **you** passed an `idempotencyKey`. A `503` on a
bare `POST` is not replayed: it may already have been applied, and a silent
duplicate is worse than an error you can see.

Since 0.1.3 the client sends an `Idempotency-Key` on **every** non-safe
request, minting one when you pass none — the gateway requires the header more
widely than the published contract declares it. That minted key deliberately
does **not** make a `POST` eligible for automatic retry: a key you never saw
cannot be deliberately re-sent, and replaying a write the server may have no
claim recorded for is a duplicate, not a safe replay. Pass your own
`idempotencyKey` when you want a retry — the SDK's or your own — to be safe.

Every method takes an `AbortSignal`:

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 1_000);
await client.me.scopes({ signal: controller.signal });   // APIAbortError
```

A caller abort and a timeout are different errors (`APIAbortError` vs
`APITimeoutError`), because reporting one as the other sends whoever is
debugging it to the wrong place.

## Streaming chat

`POST /api/chat/stream` answers NDJSON — one `eventium.chat.event.v1` object
per line — not Server-Sent Events.

```ts
import { deltaText, threadIdOf } from '@eventium/sdk';

const thread = await client.chat.threads.create({ title: 'Helios enquiry' });

const stream = await client.chat.stream({
  message: 'What is project Helios?',
  threadId: threadIdOf(thread),
});

for await (const event of stream) {
  if (event.type === 'atlas.evidence') console.log('[evidence]', event.data?.source);
  process.stdout.write(deltaText(event));
}

console.log('complete:', stream.completed);
```

A turn happens inside a thread, so `threadId` is **required**. It was optional
through 0.1.2, and the one-argument form earlier copies of this README printed
could not succeed — the gateway answers `422`. `threadIdOf` is used rather than
`thread.id` because the gateway returns the id under `id` on some responses and
`thread_id` on others.

Breaking out of the loop closes the body, which is how a turn is cancelled
from the client side. An `error` event throws `StreamError`, and a stream that
ends without its terminal `done` event throws too — a 200 status is not
evidence that a turn finished.

To resume rather than re-run, pass `lastEventId: stream.lastEventId` **and the
same `clientRequestId` the interrupted turn used**:

```ts
// Mint it yourself when you intend to be able to resume, so you still hold the
// value after the connection drops.
const clientRequestId = crypto.randomUUID();
const threadId = threadIdOf(thread);

const stream = await client.chat.stream({ message, threadId, clientRequestId });

// ... the connection drops mid-turn ...

const resumed = await client.chat.stream({
  message,
  threadId,
  clientRequestId, // the SAME value, not a new one
  lastEventId: stream.lastEventId,
});
```

`clientRequestId` is the turn's durable execution identity, not a trace id. A
reconnect carrying an **unknown** value makes the server dispatch a *second
execution* instead of re-attaching to the first — a silent duplicate run that
costs a metered unit and produces a second answer, rather than a visible
error. Mint it once per logical turn (the SDK does when you omit it) and keep
the value if you intend to resume.

`stream.text()` consumes the stream and returns the assistant text, and still
throws on a failure, so it is not a way to ignore one.

## Logging and secrets

Nothing in this library logs a credential. Pass any logger with a `debug`
method and request logging passes every header and body through an allow-list
redactor:

```ts
const client = new Eventium({ logger: console });
```

`client.describe()`, `inspect(client)` and `JSON.stringify(client)` all mask
the key. Other security defaults, each enforced rather than documented:

- a credential is never sent over plaintext `http://` to anything but
  localhost — the constructor throws;
- a credential is refused in a browser unless you pass
  `dangerouslyAllowBrowser: true`;
- redirects are not followed by default and **never** followed across origins
  while holding a credential;
- a credential passed through `defaultHeaders` is refused;
- a plaintext `http://` webhook destination outside localhost is refused.

See `sdk/python/docs/SECURITY.md`, which covers both SDKs.

## MCP

Eventium is also a hosted MCP server. MCP is a **separate protocol** from this
REST API, and this SDK does not reimplement it. Use an MCP client with the
endpoint from `(await client.platform.config()).mcp_url`.

`client.mcp.tools.*` is the REST gateway's catalogue view, which is a different
thing from an MCP session. See `sdk/python/docs/MCP.md`, including the current
platform limitation that makes the hosted MCP lane reject every key.

## Contract pinning and drift

The contract this release was built against ships inside the package:

```ts
import { contractSnapshot, contractVersion } from '@eventium/sdk';

contractVersion();    // '2026-12-10.1'
contractSnapshot();   // the full OpenAPI document
```

```bash
npm run contract:drift     # 0 none, 1 additive, 2 breaking, 3 unreachable
```

That runs the same shared pipeline the Python SDK runs, so the two cannot
disagree about whether the contract has moved.

## Development

```bash
npm install
npm test              # offline suite, no network
npm run test:live     # public live checks; authorised ones skip
npm run typecheck
npm run build
```

## License

Apache-2.0. See [LICENSE](LICENSE).
