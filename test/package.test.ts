/**
 * Package metadata, and the rule that every published URL must be real.
 *
 * This file exists because of a mistake worth not repeating. The first cut of
 * these SDKs shipped URLs that did not exist, and an author address nobody had
 * verified. Registry metadata is **immutable per version** on both npm and
 * PyPI, so a wrong link is published forever — and a package whose "report a
 * bug" link 404s is the same class of defect as an earlier example that
 * named a package existing nowhere.
 *
 * URLs are checked twice: offline against an allow-list carrying the date each
 * was fetched, and live by `npm run test:live`. The allow-list is the part
 * that matters — a live-only check passes in a repository where nobody runs
 * the live suite.
 *
 * The same assertions exist in `sdk/python/tests/test_package_metadata.py`,
 * and this file checks that the two packages agree.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { VERSION } from '../src/index.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));

interface PackageJson {
  name: string;
  version: string;
  license: string;
  author: string;
  homepage: string;
  bugs?: { url?: string };
  repository?: unknown;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  publishConfig?: Record<string, unknown>;
  files?: string[];
  exports?: Record<string, unknown>;
  type?: string;
}

const pkg = JSON.parse(readFileSync(`${HERE}../package.json`, 'utf8')) as PackageJson;

/** Legal owner. Eventium is the product; the entity is Titan Virtual Corp. */
const LEGAL_OWNER = 'Titan Virtual Corp.';

/** The address published on https://www.eventium.ai/contact. */
const CONTACT_EMAIL = 'info@titanvx.com';

/** Every URL this package may publish, each fetched and 2xx on 2026-11-11. */
const VERIFIED_URLS = [
  'https://developer.eventium.ai/sdks/',
  'https://api.eventium.ai/api/openapi.json',
  'https://www.eventium.ai/contact',
];

/** Published once, does not exist. Re-adding one is the regression. */
const KNOWN_BAD_URLS = [
  'https://developer.eventium.ai/support/',
  'https://developer.eventium.ai/support',
  'https://developer.eventium.ai/sdks/typescript/',
  'https://developer.eventium.ai/sdks/typescript/changelog/',
  'https://developer.eventium.ai/sdks/python/',
];

function publishedUrls(): string[] {
  const found = [pkg.homepage, pkg.bugs?.url].filter((u): u is string => Boolean(u));
  if (typeof pkg.repository === 'string') found.push(pkg.repository);
  else if (pkg.repository && typeof pkg.repository === 'object') {
    const url = (pkg.repository as { url?: string }).url;
    if (url) found.push(url);
  }
  return found;
}

describe('published URLs', () => {
  it('are all on the verified list', () => {
    for (const url of publishedUrls()) {
      expect(
        VERIFIED_URLS.includes(url),
        `${url} has not been verified. Fetch it, confirm a 2xx, and add it to ` +
          `VERIFIED_URLS with the date — do not type a URL into package metadata.`,
      ).toBe(true);
    }
  });

  it('include none of the URLs that were removed for not existing', () => {
    const published = new Set(publishedUrls());
    for (const bad of KNOWN_BAD_URLS) {
      expect(published.has(bad), `${bad} does not exist and was removed once already`).toBe(false);
    }
  });

  it('include a place to report a problem', () => {
    expect(pkg.bugs?.url, 'no bugs.url is published').toBeTruthy();
  });

  it('omit a repository field while the repository is private', () => {
    // git.eventium.ai answers 303 to a login page. An npm `repository` field
    // pointing there renders a link nobody outside the company can open, and
    // npm provenance needs a PUBLIC repo on a supported CI regardless.
    expect(pkg.repository).toBeUndefined();
  });

  it('are absent from the README in their dead form', () => {
    const readme = readFileSync(`${HERE}../README.md`, 'utf8');
    for (const bad of KNOWN_BAD_URLS) {
      expect(readme.includes(bad), `the README links ${bad}, which does not exist`).toBe(false);
    }
  });
});

describe('ownership and licensing', () => {
  it('names the legal owner, not the product, as the author', () => {
    expect(pkg.author).toContain(LEGAL_OWNER);
    expect(pkg.author).toContain(CONTACT_EMAIL);
  });

  it('declares Apache-2.0 and ships the file', () => {
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.files).toContain('LICENSE');
    const licence = readFileSync(`${HERE}../LICENSE`, 'utf8');
    expect(licence).toContain('Apache License');
    expect(licence).toContain(`Copyright 2026 ${LEGAL_OWNER}`);
  });

  it('ships the changelog and readme in the tarball', () => {
    expect(pkg.files).toContain('CHANGELOG.md');
    expect(pkg.files).toContain('README.md');
  });

  it('ships the NOTICE in the tarball', () => {
    // Apache-2.0 4(d) obliges a redistributor to propagate a NOTICE that is
    // present in the work. Writing the file is not what discharges that --
    // putting it in the artifact is. This package's `files` list omitted it
    // while the licensing record called the item done, because the record
    // was written from the intent rather than from the artifact.
    expect(pkg.files).toContain('NOTICE');
    const notice = readFileSync(`${HERE}../NOTICE`, 'utf8');
    expect(notice).toContain(`Copyright 2026 ${LEGAL_OWNER}`);
    expect(notice).toContain('Apache License');
    expect(notice).toContain('@eventium/sdk');
  });
});

describe('publish configuration', () => {
  it('does not request provenance, which cannot be produced here', () => {
    // npm generates provenance only from GitHub Actions or GitLab CI/CD on a
    // cloud-hosted runner, and not from a private repository. This repo is a
    // private self-hosted Gitea, so `provenance: true` would FAIL the publish
    // rather than degrade gracefully.
    expect(pkg.publishConfig?.provenance).toBeUndefined();
  });

  it('publishes the scoped package publicly', () => {
    // A scoped package defaults to restricted, which would publish a private
    // package to a paid org rather than an open one.
    expect(pkg.name).toBe('@eventium/sdk');
    expect(pkg.publishConfig?.access).toBe('public');
  });

  it('never claims the third-party unscoped name', () => {
    // `eventium` on npm has belonged to someone else since 2015.
    expect(pkg.name).not.toBe('eventium');
  });
});

describe('package shape', () => {
  it('keeps the runtime dependency-free', () => {
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });

  it('declares the Node floor its CI tests', () => {
    expect(pkg.engines?.node).toBe('>=18.0.0');
  });

  it('exports both module formats with types', () => {
    const root = pkg.exports?.['.'] as Record<string, string>;
    expect(root.types).toBe('./dist/index.d.ts');
    expect(root.import).toBe('./dist/index.js');
    expect(root.require).toBe('./dist/index.cjs');
  });

  it('keeps VERSION and package.json in agreement', () => {
    expect(VERSION).toBe(pkg.version);
  });

  it('keeps the lockfile in agreement too', () => {
    // 0.1.2 exists as a release partly because these three drifted. The
    // lockfile records the package's own version twice: the document root and
    // the root package entry.
    const lock = JSON.parse(readFileSync(`${HERE}../package-lock.json`, 'utf8')) as {
      version: string;
      packages: Record<string, { version?: string }>;
    };
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages['']?.version).toBe(pkg.version);
  });

  it('has the version as the NEWEST released changelog heading, not merely present', () => {
    // DELIBERATELY AN EQUALITY, NOT A MEMBERSHIP. The obvious form of this
    // test is `expect(changelog).toContain(pkg.version)`, and it is close to
    // worthless: once the first entry is written, "the version appears
    // somewhere in the changelog" is satisfied forever, including by a release
    // that forgot to add its own entry and by one whose entry is for an older
    // version. What has to hold is that the TOP released heading is THIS
    // version -- so a bump without an entry fails, and an entry added below an
    // older one fails too.
    const changelog = readFileSync(`${HERE}../CHANGELOG.md`, 'utf8');
    const headings = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1] as string);
    const released = headings.filter((h) => h.toLowerCase() !== 'unreleased');
    expect(released.length, 'the changelog records no released version').toBeGreaterThan(0);
    expect(released[0]).toBe(pkg.version);
  });
});

describe('cross-language agreement on metadata', () => {
  it('matches the Python package on owner, contact and licence', () => {
    const pyproject = readFileSync(`${HERE}../../python/pyproject.toml`, 'utf8');
    expect(pyproject).toContain(LEGAL_OWNER);
    expect(pyproject).toContain(CONTACT_EMAIL);
    expect(pyproject).toContain('license = "Apache-2.0"');
  });

  it('publishes the same verified URL set as the Python package', () => {
    const pyproject = readFileSync(`${HERE}../../python/pyproject.toml`, 'utf8');
    const urlBlock = pyproject.slice(pyproject.indexOf('[project.urls]'));
    const pythonUrls = new Set(
      [...urlBlock.matchAll(/"(https:\/\/[^"]+)"/g)].map((m) => m[1] as string),
    );
    for (const url of pythonUrls) {
      expect(VERIFIED_URLS.includes(url), `${url} is published by Python but unverified here`).toBe(
        true,
      );
    }
  });

  // `gitHead` is STAMPED at publish time by scripts/githead.mjs and CLEARED afterwards,
  // because npm silently fails to add it when publishing from a linked git worktree:
  // @npmcli/package-json resolves `.git/HEAD` as a file path and swallows the error with
  // a literal `// do nothing`, never shelling out to git. A COMMITTED value would be
  // correct for exactly one commit and silently wrong for every commit after, so this
  // asserts the field is absent from the repository. If a publish failed midway and left
  // one behind, this test is what catches it before it is committed.
  it('carries no committed gitHead', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      gitHead?: string;
    };
    expect(pkg.gitHead).toBeUndefined();
  });
});
