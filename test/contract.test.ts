/**
 * The SDK's surface against the published contract, in both directions, plus
 * cross-language agreement with the Python SDK.
 *
 * These are the tests that make the support matrix enforceable rather than
 * aspirational, and they are deliberately the same assertions as
 * `sdk/python/tests/test_contract_coverage.py`:
 *
 * - every path the SDK calls must be in the published contract;
 * - every published operation must be either wrapped or listed as deliberately
 *   excluded;
 * - the vendored contract must be byte-identical to the authoritative one, so
 *   the two languages cannot be built against different documents.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { contractSnapshot, contractVersion, Eventium, pageItems, PATHS } from '../src/index.js';

const CONTRACT = contractSnapshot();
const CONTRACT_PATHS = new Set(Object.keys(CONTRACT.paths));
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const AUTHORITATIVE = `${HERE}../../contract/openapi.json`;
const LOCK = `${HERE}../../contract/contract.lock.json`;
const VENDORED = `${HERE}../src/contract/openapi.json`;
const PYTHON_SHARED = `${HERE}../../python/src/eventium/resources/_shared.py`;

/**
 * Published operations this release deliberately does not wrap.
 *
 * All nine are `auth_flow`: browser session flows that set an HttpOnly,
 * `__Host-` prefixed cookie and require an `X-CSRF-Token` with an
 * allow-listed `Origin`. A server-to-server process has none of those, so
 * wrapping `password/sign-in` would produce a method that either does not work
 * or encourages a server to collect and forward end-user passwords.
 *
 * Adding an entry here is a decision; it is not a way to silence this test.
 */
const EXCLUDED: Record<string, string> = {
  'GET /api/auth/session': 'browser session flow; me.scopes() answers for a key',
  'POST /api/auth/password/sign-in': 'browser session flow, sets an HttpOnly cookie',
  'POST /api/auth/password/sign-up': 'browser session flow',
  'POST /api/auth/password/reset': 'browser session flow',
  'POST /api/auth/password/recovery/confirm': 'browser session flow',
  'GET /api/auth/password/recovery/callback': 'browser redirect callback',
  'GET /api/auth/oauth/google/start': 'browser redirect flow',
  'GET /api/auth/oauth/callback': 'browser redirect callback',
  'POST /api/auth/logout': 'browser session flow',
};

function publishedOperations(): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries(CONTRACT.paths)) {
    for (const method of Object.keys(item)) {
      if (HTTP_METHODS.has(method.toLowerCase())) {
        out.push(`${method.toUpperCase()} ${path}`);
      }
    }
  }
  return out.sort();
}

describe('the pinned contract', () => {
  it('is the document we think it is', () => {
    expect(CONTRACT.info.title).toBe('Eventium API');
    expect(CONTRACT.info.version).toBe('2026-12-10.1');
    expect(CONTRACT.servers?.[0]?.url).toBe('https://api.eventium.ai');
    expect(CONTRACT_PATHS.size).toBe(37);
    expect(publishedOperations()).toHaveLength(42);
  });

  it('declares the credential this SDK sends', () => {
    const schemes = (CONTRACT.components as { securitySchemes: Record<string, unknown> })
      .securitySchemes;
    expect(schemes.ApiKeyAuth).toEqual({ type: 'apiKey', in: 'header', name: 'X-Api-Key' });
    // BearerAuth is GONE from the contract as of the 37/42 re-pin, and this
    // assertion is INVERTED rather than deleted. It used to assert the
    // PRESENCE of a credential production refuses -- in a test named for the
    // credential this SDK actually sends. An SDK that advertises a rejected
    // auth scheme sends developers to debug their token instead of their
    // header, so the absence is the property worth guarding.
    expect(schemes.BearerAuth).toBeUndefined();
    expect(Object.keys(schemes).sort()).toEqual(['ApiKeyAuth']);
  });

  it('is byte-identical to the authoritative snapshot', () => {
    // If these diverge, the two language SDKs are built against different
    // documents and the shared pipeline has stopped being shared.
    const digest = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');
    expect(digest(VENDORED)).toBe(digest(AUTHORITATIVE));
  });

  it('matches the lock file', () => {
    const lock = JSON.parse(readFileSync(LOCK, 'utf8')) as {
      contract_version: string;
      path_count: number;
      operation_count: number;
      file_sha256: string;
    };
    expect(lock.contract_version).toBe(contractVersion());
    expect(lock.path_count).toBe(37);
    expect(lock.operation_count).toBe(42);
    // STILL FAILS ON A MISMATCH -- this block only explains WHY, and that is
    // the point. The lock holds the digest of the COMMITTED blob (LF). This
    // hashes the WORKING TREE. On a checkout made before .gitattributes
    // gained the openapi.json eol=lf rule, the working tree is CRLF and git
    // reports the tree CLEAN, because its clean filter normalises on read --
    // so the defect is invisible to git status, and this digest is the only
    // thing that sees it.
    //
    // Diagnosed 2026-11-26 after Phase 7 hit it three runs running and
    // reported *.json as uncovered. The rule DOES cover it; it simply does
    // not retroactively rewrite a tree already on disk. Declared is not in
    // effect.
    //
    // NOT normalised before hashing, deliberately: that would make this pass
    // against a tree not matching its lock, and this is the only one of the
    // three contract checks that can see a formatting-only change. The other
    // two compare the copies to each other, or exit 0 on additive drift.
    const onDisk = readFileSync(AUTHORITATIVE);
    const actual = createHash('sha256').update(onDisk).digest('hex');
    if (actual !== lock.file_sha256) {
      // Drop CR by VALUE where it precedes LF. Byte-exact, no escapes.
      const asLf = Buffer.from(
        onDisk.filter((byte, i) => !(byte === 13 && onDisk[i + 1] === 10)),
      );
      const lfDigest = createHash('sha256').update(asLf).digest('hex');
      if (lfDigest === lock.file_sha256) {
        const NL = String.fromCharCode(10);
        throw new Error(
          [
            'The contract MATCHES its lock, but your working tree has CRLF',
            'line endings, so the raw bytes hash differently.',
            '',
            '  on disk    ' + actual,
            '  LF-normal  ' + lfDigest + '   <- equals the lock',
            '',
            'The repository is CORRECT and needs no commit. Your checkout',
            'predates the openapi.json eol=lf rule in .gitattributes, which',
            'governs commit and checkout but does not rewrite a tree already',
            'on disk.',
            '',
            'To fix the tree: delete every covered file and restore it from',
            'the index. Covered names are openapi.json and contract.lock.json,',
            'at any depth -- 11 files today, so list them with git ls-files',
            'rather than by hand.',
            '',
            'Do NOT fix this by normalising before hashing. That makes the',
            'guard tolerate a tree that does not match its lock.',
          ].join(NL),
        );
      }
    }
    expect(actual).toBe(lock.file_sha256);
  });
});

describe('coverage', () => {
  it('calls only published paths', () => {
    for (const [name, path] of Object.entries(PATHS)) {
      expect(CONTRACT_PATHS.has(path), `${name} -> ${path} is not published`).toBe(true);
    }
  });

  it('wraps or deliberately excludes every published operation', () => {
    const wrapped = new Set<string>(Object.values(PATHS));
    const unaccounted = publishedOperations().filter((operation) => {
      if (operation in EXCLUDED) return false;
      const path = operation.slice(operation.indexOf(' ') + 1);
      return !wrapped.has(path);
    });
    expect(
      unaccounted,
      'published operations neither wrapped nor excluded. Wrap them, or add ' +
        'them to EXCLUDED with a reason and record it in the support matrix.',
    ).toEqual([]);
  });

  it('excludes only operations that exist', () => {
    // An exclusion for an operation that no longer exists is stale
    // bookkeeping that would hide a genuine gap.
    const published = new Set(publishedOperations());
    for (const operation of Object.keys(EXCLUDED)) {
      expect(published.has(operation), `${operation} is excluded but not published`).toBe(true);
    }
  });

  it('excludes only auth_flow operations', () => {
    for (const operation of Object.keys(EXCLUDED)) {
      const [method, path] = operation.split(' ') as [string, string];
      const tier = (CONTRACT.paths[path]?.[method.toLowerCase()] as { 'x-eventium-tier'?: string })[
        'x-eventium-tier'
      ];
      expect(tier, `${operation} is tier ${tier}`).toBe('auth_flow');
    }
  });

  it('calls no privileged or internal path', () => {
    for (const path of Object.values(PATHS)) {
      expect(path.startsWith('/api/internal/')).toBe(false);
      expect(path.startsWith('/internal/')).toBe(false);
      expect(path.startsWith('/api/admin/')).toBe(false);
      expect(path.includes('/apex/admin')).toBe(false);
    }
  });

  it('claims no projects operation anywhere', () => {
    // The contract has no /projects collection. If this SDK ever grows
    // client.projects without the contract growing the operation, this fails,
    // which is the point.
    expect([...CONTRACT_PATHS].some((path) => path.includes('project'))).toBe(false);
    expect(Object.values(PATHS).some((path) => path.includes('/projects'))).toBe(false);
    const client = new Eventium({ apiKey: 'evk_x', env: {} });
    expect('projects' in client).toBe(false);
  });
});

describe('cross-language agreement', () => {
  it('uses exactly the same path table as the Python SDK', () => {
    // Parsed from the Python source rather than duplicated here: a copy would
    // drift, and the point is that there is one set of operations.
    const source = readFileSync(PYTHON_SHARED, 'utf8');
    const table = source.slice(source.indexOf('PATHS: Dict[str, str] = {'));
    const pythonPaths = new Set(
      [...table.matchAll(/"((?:\/api|\/v1)[^"]*)"/g)].map((match) => match[1] as string),
    );
    const typescriptPaths = new Set<string>(Object.values(PATHS));
    expect([...typescriptPaths].filter((path) => !pythonPaths.has(path))).toEqual([]);
    expect([...pythonPaths].filter((path) => !typescriptPaths.has(path))).toEqual([]);
  });

  it('names the same fourteen namespaces as the Python SDK', () => {
    const client = new Eventium({ apiKey: 'evk_x', env: {} });
    // camelCase here, snake_case there; the set is the same.
    const namespaces = [
      'health',
      'platform',
      'me',
      'apiKeys',
      'webhooks',
      'chat',
      'mcp',
      'skills',
      'marketplace',
      'documents',
      'media',
      'workspaces',
      'devAgent',
      'developer',
    ];
    for (const name of namespaces) {
      expect(name in client, `client.${name} is missing`).toBe(true);
    }
    expect(namespaces).toHaveLength(14);
  });
});

// -- SDK-DEFECT-01 ----------------------------------------------------------

/**
 * Every array-valued property of a 2xx response in the pinned contract.
 *
 * Derived, not transcribed. A hand-kept list is exactly what failed: it
 * omitted `keys` and nobody noticed, because the fixture that would have
 * caught it had been written to the same wrong shape.
 */
function contractCollectionKeys(): Set<string> {
  const schemas = (CONTRACT.components?.schemas ?? {}) as Record<string, unknown>;

  // Depth-bounded: a $ref cycle in the document must make this test give up,
  // not exhaust the stack.
  const resolve = (schema: unknown, depth = 0): Record<string, unknown> => {
    if (typeof schema !== 'object' || schema === null || depth > 8) return {};
    const record = schema as Record<string, unknown>;
    const ref = record.$ref;
    if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
      return resolve(schemas[ref.slice(ref.lastIndexOf('/') + 1)], depth + 1);
    }
    return record;
  };

  const names = new Set<string>();
  for (const operations of Object.values(CONTRACT.paths)) {
    for (const operation of Object.values(operations)) {
      if (typeof operation !== 'object' || operation === null) continue;
      const responses = (operation as Record<string, unknown>).responses;
      if (typeof responses !== 'object' || responses === null) continue;
      for (const [status, response] of Object.entries(responses)) {
        if (!status.startsWith('2')) continue;
        const content = (response as Record<string, unknown>)?.content;
        if (typeof content !== 'object' || content === null) continue;
        for (const media of Object.values(content as Record<string, unknown>)) {
          const schema = resolve((media as Record<string, unknown>)?.schema);
          const properties = schema.properties;
          if (typeof properties !== 'object' || properties === null) continue;
          for (const [name, property] of Object.entries(properties)) {
            if (resolve(property).type === 'array') names.add(name);
          }
        }
      }
    }
  }
  return names;
}

describe('page collections (SDK-DEFECT-01)', () => {
  it('still finds collections to require', () => {
    // Guards the guard: if the extraction above silently stops matching the
    // document's shape, the next test would pass vacuously.
    const found = contractCollectionKeys();
    expect(found.size).toBeGreaterThanOrEqual(5);
    expect(found.has('keys')).toBe(true);
  });

  it('recognises every collection key the contract declares', () => {
    const missing = [...contractCollectionKeys()].filter(
      (name) => pageItems({ [name]: [1] }).length === 0,
    );
    expect(
      missing,
      `the contract returns ${missing.join(', ')} but pageItems does not look there, ` +
        `so those operations return an empty array from a successful response ` +
        `(this is SDK-DEFECT-01, which was exactly 'keys')`,
    ).toEqual([]);
  });

  it('reads the api-keys collection', () => {
    expect(pageItems({ keys: [{ id: 'k1' }, { id: 'k2' }] })).toEqual([
      { id: 'k1' },
      { id: 'k2' },
    ]);
  });

  it('leaves an empty collection empty', () => {
    expect(pageItems({ keys: [] })).toEqual([]);
  });

  it('does not mistake a non-array "keys" for a collection', () => {
    // "keys" is an ordinary English word; a scalar or object under it is not
    // a page, and must not be coerced into one.
    expect(pageItems({ keys: 7 })).toEqual([]);
    expect(pageItems({ keys: { a: 1 } })).toEqual([]);
    expect(pageItems({ keys: null })).toEqual([]);
  });

  it('gives "keys" the lowest precedence', () => {
    // Appended, not inserted: a response carrying both resolves as it did
    // before this key existed.
    expect(pageItems({ items: [1], keys: [2, 3] })).toEqual([1]);
    expect(pageItems({ listings: [1], keys: [2, 3] })).toEqual([1]);
  });

  it('is unchanged for a malformed or empty payload', () => {
    expect(pageItems(null)).toEqual([]);
    expect(pageItems('nonsense')).toEqual([]);
    expect(pageItems({ meta: { total: 0 } })).toEqual([]);
    expect(pageItems([1, 2, 3])).toEqual([1, 2, 3]);
  });
});
