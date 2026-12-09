# Changelog

All notable changes to `@eventium/sdk` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package
follows [Semantic Versioning](https://semver.org/).

Two things version independently and both appear in each entry: the **package
version**, which is what `npm` installs, and the **contract version**
(`info.version` in the published OpenAPI document), which is the API surface
the release was built and tested against. A contract change that adds
operations is a minor release here; one that removes or changes an operation
is a major release, because it breaks callers.

## [Unreleased]

## [0.1.0] — 2026-11-11

First release. Contract version **2026-08-11**, pinned in the package at
`src/contract/openapi.json` and inlined into both builds
(canonical sha256 `f4cef80a67595687de1630766394cfa4f6c79d3467a40513722b20dc64d380fb`).

### Added

- The `Eventium` client, covering all 39 operations in the published developer
  contract that are reachable with a server-to-server credential, across
  twelve namespaces: `health`, `platform`, `me`, `apiKeys`, `webhooks` (with
  `webhooks.endpoints`), `chat` (with `chat.threads`), `mcp.tools`, `skills`,
  `marketplace`, `documents`, `media`, `workspaces`.
- Dual **ESM and CommonJS** builds with full type declarations for each, and
  **zero runtime dependencies** — the platform's own `fetch`,
  `ReadableStream` and `AbortController`.
- Runtime support for Node 18+, Deno, Bun and `fetch`-based edge runtimes.
- Open response types that preserve unknown fields, so a gateway release
  cannot make a field unreachable until the SDK catches up; closed request
  types where the contract publishes a schema, with an `extra` escape hatch
  where it does not.
- A structured error hierarchy that normalises all three dialects the gateway
  emits — the canonical `eventium.error.v1` envelope, the credential layer's
  flat `{ "error": "..." }`, and the framework's routing error — into one set
  of fields (`code`, `retryable`, `retryableStated`, `requestId`, `details`,
  `capability`).
- NDJSON streaming for `POST /api/chat/stream` as an async iterable, with
  `Last-Event-ID` resumption, cancellation by breaking out of the loop,
  out-of-order sequence detection, and a truncated-stream error so a 200 is
  never mistaken for a completed turn.
- Bounded retries with exponential backoff and full jitter, honouring
  `Retry-After`. Non-idempotent requests are retried only on an explicit
  server `retryable: true` or a caller-supplied `idempotencyKey`.
- Separate request and stream timeout budgets, and an `AbortSignal` on every
  method. A caller abort (`APIAbortError`) and a timeout (`APITimeoutError`)
  are distinct errors.
- Secret redaction across logging, `describe()`, `util.inspect`,
  `JSON.stringify` and error text, by an allow-list of header and body field
  names rather than by pattern matching — the same name lists as the Python
  SDK's.
- **Browser safety as an enforced rule**: constructing a client with a
  credential in a browser throws, because anything in a bundle is readable by
  anyone who loads the page. `docs/examples/browserProxy.ts` shows the
  supported alternative — your server holds the key, the browser holds a
  session with your app, and the Eventium scope comes from your user record
  rather than from the request body.
- Further security defaults, each with a test: no credential over plaintext
  `http://` outside localhost; redirects off by default and never followed
  cross-origin while holding a credential; a credential in `defaultHeaders`
  refused; a plaintext public webhook destination refused; path identifiers
  percent-encoded so one cannot address a different operation.
- `contractSnapshot()` / `contractVersion()`, and `npm run contract:drift`,
  which runs the **same shared pipeline** as the Python SDK so the two cannot
  disagree about whether the contract has moved.
- A test suite of 241 offline tests plus 18 live checks, including tests that
  assert cross-language agreement: the path table and the namespace set are
  compared against the Python SDK's, and the vendored contract is compared
  byte-for-byte against the authoritative snapshot.
- Five executable examples in `docs/examples/`, each imported by its published
  package name and run by `test/examples.test.ts` — so a published example
  cannot drift from the library.

### Known limitations

Properties of the platform contract as of this release, not defects in the
library. Each is recorded with its evidence in
`sdk/python/docs/API-SUPPORT-MATRIX.md`, which governs both SDKs.

- **No project collection.** The contract publishes no `/projects` operation;
  discovery goes through `client.me.scopes()`. A `/v1/projects` route is
  registered on the gateway but unpublished, so this SDK does not call it.
- **No cursor pagination.** The only paging control in the whole published
  contract is `limit` on `GET /api/webhooks/deliveries`.
- **No published idempotency semantics.** The header is accepted and
  forwarded, and the SDK uses it in its own retry decision, but no published
  operation documents idempotent replay.
- **Nova, Orion, Forge, Apex, Pilot, Aurora and Atlas have no dedicated
  published operations.** They are reachable only through the generic chat,
  document, marketplace and workspace operations this SDK wraps.
- **No webhook signature verification.** The contract publishes no signing
  header, algorithm or secret distribution, and a verifier written against a
  guess would either reject valid deliveries or accept forged ones.
- **A non-sandbox API key currently cannot call the public API.** It fails a
  plan-limits gate with `503` before reaching any handler. That is an
  owner-side commercial decision, and it is why this release's live
  verification covers the unauthenticated and authentication-failure paths but
  not an authorised round trip.

[Unreleased]: https://developer.eventium.ai/sdks/typescript/changelog/
[0.1.0]: https://developer.eventium.ai/sdks/typescript/changelog/
