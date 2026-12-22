/**
 * The pinned contract this release was built and tested against.
 *
 * Shipped inside the package so a client can state which contract it
 * implements without reaching the network, and so a drift check can compare
 * the pinned copy against the live one.
 *
 * The import is a JSON module, which both the ESM and CJS builds inline, so
 * there is no runtime file read and the bundle works in a browser.
 */

import document from './contract/openapi.json' with { type: 'json' };

export interface ContractDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  servers?: Array<{ url: string; description?: string }>;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The pinned OpenAPI document. */
export function contractSnapshot(): ContractDocument {
  return document as unknown as ContractDocument;
}

/** The `info.version` of the pinned contract, e.g. `'2026-12-10.1'`. */
export function contractVersion(): string {
  return contractSnapshot().info.version;
}
