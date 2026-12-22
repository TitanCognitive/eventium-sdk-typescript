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

## [0.1.6] - 2026-12-22

Package version **0.1.6**. Contract version **2026-12-10.1** (was 2026-12-09.3). No operation was added,
removed or changed, and no client behaviour changed.

### Changed

- The bundled contract is re-pinned to `2026-12-10.1`, the version the API serves today.

### Fixed

- A schema description in the bundled contract named an internal development branch. It
  now reads "Fields that exist only in unreleased work are deliberately absent." The
  name shipped in 0.1.5's `dist/` and sourcemaps; it is absent from this release.


## [0.1.5] - 2026-12-11

Package version **0.1.5**. Contract version **2026-12-09.3**, unchanged. No client
behaviour changed: this release exists so the artifact can be tied to a source commit.

### Added - `gitHead` stamped at publish time

Published `0.1.4` and every release before it name **no commit**: `gitHead` absent and
`repository` absent, so nobody can tie the published bytes to a revision. npm is supposed
to add `gitHead` itself, and silently did not.

**Mechanism, from npm's own source rather than inferred.**
`@npmcli/package-json/lib/normalize.js:396-404` resolves `.git/HEAD` as a FILE PATH and
swallows any failure with a literal `// do nothing`. It never shells out to git. These
packages are published from a **linked git worktree**, where `.git` is a pointer file, so
that path cannot resolve and the field is dropped with no diagnostic -- npm cannot
distinguish a non-git directory from a worktree and calls both "no git information".
`gitHead` is also a publish-time step, which is independently why `npm pack` cannot be
used to test for it.

Measured with a control: `express@4.21.2`, published from a normal clone, carries
`gitHead 1faf228935aa0a13`; this package carried neither field.

`scripts/githead.mjs` computes it at publish time instead. The normalizer's guard is
`!data.gitHead`, so a value already present is honoured, and `git rev-parse HEAD` works
correctly in a worktree -- precisely where npm's own reader fails. Recomputed on every
publish, so it is correct per artifact rather than a committed constant that would be
right for exactly one commit and silently wrong afterwards.

It **fails closed**: a `git rev-parse` error, or anything that is not a 40-character sha,
exits non-zero and the publish does not happen. Publishing an artifact nobody can tie to
a commit is the defect being fixed, so a missing commit is a refusal rather than a
warning.

A test asserts the repository's `package.json` carries **no** `gitHead`, which catches a
failed publish that left a stamp behind before it can be committed. Verified to
discriminate: with a value stamped the test FAILS; cleared, the suite passes.

`repository` is deliberately **not** added. This SDK family declares no public source URL
on purpose, having already shipped one dead URL, and the source lives in a private
monorepo. `gitHead` declares a commit without claiming a public URL.

## [0.1.4] - 2026-12-11

**Renumbered from 0.1.3, which was already taken on npm by a build that does NOT
contain these fixes.** This entry was written as `0.1.3` and the package version was
bumped to match, but `@eventium/sdk@0.1.3` had already been published from an earlier
commit, and npm forbids republishing a version. Verified against the published
artifact rather than inferred from dates. `0.1.3`'s `dist/index.js` contains exactly
one header-assignment site:

```js
if (spec.idempotencyKey) headers.set("idempotency-key", spec.idempotencyKey);
```

It sets the header **only when the caller already supplied one, and never mints**, so a
plain `createThread()` sends no header and is refused. This release sets
`spec.idempotencyKey || newIdempotencyKey()` for every non-safe method. So the fixes
below were stranded on a branch at a consumed version number, and every `0.1.3`
consumer still has both chat operations broken. That is the whole reason this release
exists.

(Stated precisely because the first draft of this entry claimed `0.1.3` had *no*
assignment site at all. That was wrong, and wrong because of the instrument: the
search was for `Idempotency-Key` while the emitted code spells it `idempotency-key`.
The defect is real; the reason is that it does not mint, not that it never sets.)

Package version **0.1.4**. Contract version **2026-12-09.3** (37 paths),
pinned in the package at `src/contract/openapi.json` and **unchanged by this
release** - the fixes below correct what this client sends, not the API surface
it is built against. Re-pinning is a separate coordinated change.

### Fixed - both chat operations were unusable, in every release before this one

Measured against the deployed service on 2026-12-11, not reasoned about. Both
defects were invisible to the offline suite because the test gateway accepted
any request it was given.

* **`Idempotency-Key` is now sent on every non-safe request.** Without it
  `POST /api/chat/threads` answers `422 VALIDATION_FAILED` with
  `details.field = "Idempotency-Key"` and the message
  `Idempotency-Key is required.`; with it, `201` and the thread is created.
  The header goes on in the transport layer, so every operation is covered and
  a new resource method cannot forget it.

  It is sent **unconditionally on every method except GET, HEAD and OPTIONS**,
  rather than on the five operations the contract names, because the contract
  understates the requirement: the gateway's idempotency claim defaults to
  required and is taken on ~50 non-test call sites, exactly one of which opts
  out, while the published document marks the header required on five
  operations. A client implementing the contract exactly still omits the header
  across that difference, and would break again the next time the server adds a
  path. The product's own web client reaches the same conclusion independently
  and sets the header on every non-GET/HEAD request without consulting the
  contract.

  One key is minted per **logical call** and re-sent across the SDK's own
  retries, so a retried write is deduplicated server-side rather than applied
  twice. Pass your own `idempotencyKey` if you need a retry to be safe across
  process boundaries - a key the SDK minted is one you never saw, and cannot
  deliberately re-send.

* **`chat.stream` now builds the body the operation actually requires.**
  Releases through 0.1.2 sent `{ message: '<text>' }`; the gateway answers
  `422 "message must be an object."`. The body now carries `schema_version`,
  `thread_id`, `client_request_id`, `message` as an object with a UUID `id`,
  and `mode`. `message.id` is required by the server but is not surfaced at the
  top level of the published schema, so a reader of the contract alone would not
  know to send it.

* **`chat.threads.create()` returns the thread, not the envelope around it.**
  The 201 is `{"schema_version": "1.0", "thread": {...}}`, and the published
  contract declares **no schema** for that response - only the description
  "ThreadV1" - so the contract cannot tell you this and a reader of it alone
  gets it wrong. Returning the decoded body unchanged handed back an object
  whose `id` was `undefined` from a wholly successful create, with nothing
  thrown and nothing logged; the caller discovered it one call later. The flat
  shape is still accepted, and `threadIdOf()` unwraps the envelope too, so it
  works on a raw response body as well.
* **`message.content` is checked against the server's 10,000-character bound,
  measured after trimming** - the gateway trims first and then refuses
  anything longer or empty, so a client measuring the untrimmed length would
  refuse a message the server accepts.

### Changed - one breaking signature change, in a method that could not work

* **`chat.stream({ threadId })` is REQUIRED.** It was optional, which made the
  one-argument call printed in our own README construct a request the service
  rejects. A missing `threadId` is now a `TypeError` naming it, rather than a
  `422` from the gateway.
* `chat.stream` gained `mode` (default `'auto'`; the `single`/`multi` enum
  belongs to thread creation and is refused here), `clientRequestId`,
  `messageId`, `attachmentIds`, `context`, `rule` and `idempotencyKey`.
* **Re-sending the same `clientRequestId` is how a stream resumes.** An unknown
  value on reconnect makes the server dispatch a second execution instead of
  re-attaching to the first, which is a silent duplicate run rather than a
  visible error.
* **Automatic retry behaviour is deliberately unchanged.** Retry eligibility for
  an unsafe method still requires a **caller-supplied** key or the server's own
  `retryable: true`. Had the minted key satisfied that test, the SDK would have
  begun auto-retrying `POST`s on every path, including those where no
  deduplication claim is known to exist - making a "retry" a genuine duplicate
  write.

### Added

* `threadIdOf(thread)` reads a thread's id from either `id` or `thread_id`. The
  gateway is not uniform about which it returns and neither is guaranteed by the
  published schema, so the create-then-stream flow needed an accessor rather
  than a non-null assertion at every call site.
* `newIdempotencyKey`, `newClientRequestId`, `randomUuid` and `STREAM_MODES` are
  exported.

### Fixed - the test harness, which is why this shipped four releases

* **The mock gateway now refuses a request missing a required header, exactly
  as production does** - `422`, `VALIDATION_FAILED`, the field named in
  `details.field`. It previously routed on `(method, path)` and ignored headers
  and body shape entirely. A mock that does not enforce the contract's required
  parameters certifies conformance it never tested, which is worse than having
  no mock because it produces evidence.

  Two rules are enforced. The required set is **derived from the pinned contract
  by resolving `$ref`** - every parameter in that document is a `$ref`, so an
  inline read of `operation.parameters` finds **zero** required headers and
  reports a clean result, which is the mechanism by which this shipped. And
  because the contract understates the requirement, the mock additionally
  refuses any non-safe request with no key **whatever path it is on** - a rule
  the contract cannot express.

  Verified by re-introducing the defect: **49 tests fail with it and none
  without**. Under the same injection the old blind mock left the whole suite
  green. The envelope fix was verified the same way: removing `create()`'s
  unwrap fails 1 test, and removing both it and `threadIdOf()`'s fails 9,
  including every example that creates a thread and streams against it.

* `test/resources.test.ts` asserted `Idempotency-Key` was **absent** on a media
  upload. It encoded the defect as the expectation, so it would have failed this
  fix and passed the bug - and being green, it read as deliberate coverage
  rather than as the hole it was. Inverted, with the reasoning recorded in the
  test.
* The mocked thread create was wrong twice, and each time it certified a
  defect. It first answered `t-<8 chars>`, a shape no real response has.
  Corrected to a flat UUID it still omitted the **envelope**, so `create()`
  returning the raw body looked correct offline while handing callers a thread
  with no id. Measured: with that defect present and the flat fixture,
  `examples.test.ts` is **30/30 green**; with the real envelope shape the same
  defect fails **6** tests in that file. A fixture invented rather than
  observed certifies a flow that cannot happen - the same failure class as the
  mock that ignored headers.
* Thread list fixtures returned `{ threads: [...] }`; the gateway returns
  `{ schema_version, items, next_cursor }`. Both decode, but only one is real.
* The live arm streamed without a thread, asserting a call that cannot succeed.

### Documentation

* The README and `docs/examples/streamingChat.ts` showed streaming with no
  thread. Both now create a thread and stream against its id, and both state
  the `clientRequestId` rule for resuming.

## [0.1.2] — 2026-12-10

Documentation only — no code or contract change. The `contractVersion()`
examples in the README and the `contract.ts` doc comment still read
`'2026-08-11'`; a developer comparing that worked output against their own call
would read a correct install as broken. Both now read `'2026-12-09.3'`, the
version 0.1.1 actually pins.

## [0.1.1] — 2026-12-10

Contract re-pinned to **2026-12-09.3** (canonical sha256
`9e54774c31ec4cd95f91c40f9144198da79c4fb3647086365747f78af8d55da7`), replacing
the 2026-08-11 contract from 0.1.0. 37 paths / 42 operations; this is a re-pin,
not an API-shape change at the operations this client covers.

### Fixed

- SDK-DEFECT-01 for `GET /api/me/capabilities`: `access_overlays` and
  `privileged_grants` (arrays in `CapabilityDocumentV1`) were added to the page
  collection keys; without them a successful response read as an empty list,
  indistinguishable from a genuinely empty result.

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
