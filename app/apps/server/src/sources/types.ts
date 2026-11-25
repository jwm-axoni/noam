import type { LookupFn } from "./net.js";

/**
 * The connected-sources framework's provider contract. A provider knows how to
 * validate its own config, pull items page by page (an opaque cursor), and turn
 * one item into Markdown. Everything else — where notes go, keeping the same
 * `doc_id` across runs, writing through the doc writer, permissions, locking,
 * run records — is the runner's (`runner.ts`), so a new source (a Drive folder,
 * a Notion export, …) is one file under `providers/` plus a line in
 * `registry.ts`.
 */

export class SourceError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Largest item body (HTML / storage XML) converted; a bigger one is skipped as
 * `page_too_large`. Conversion is synchronous, so this bounds how long one page
 * can hold the event loop: a worst-case 2 MB page (deeply nested quotes, callouts
 * and lists of `x<br>`) converts in well under 3 s (pinned by
 * `sources-convert.test.ts`); at the old 8 MB it took 11-14 s and up to 1 GB of heap.
 * The runner also yields to the event loop between items.
 */
export const MAX_ITEM_BYTES = 2 * 1024 * 1024;

/** One upstream item (a page). `body` is provider-native (HTML, storage XML…). */
export interface SourceItem {
  externalId: string;
  title: string;
  /** Upstream parent's externalId; a parent that is not imported counts as the root. */
  parentId: string | null;
  /** Upstream version marker (version number, content hash…). */
  version: string;
  /** Link back to the item upstream, if it has one. */
  url: string | null;
  body: string;
}

export interface PullPage {
  items: SourceItem[];
  /** Null when there is nothing more to pull. */
  nextCursor: string | null;
}

/** I/O a provider may use. Tests inject both; nothing else reaches the network. */
export interface ProviderEnv {
  fetch: typeof fetch;
  lookup: LookupFn;
  /** SOURCES_ALLOW_PRIVATE_NETWORKS: let a source reach a private/loopback address. */
  allowPrivateNetworks: boolean;
  /** The uploaded file for upload-based providers (one run = one upload). */
  upload?: Buffer;
}

/** Wikilink targets (file stems) of the items imported by this run. */
export interface LinkIndex {
  byId(externalId: string): string | null;
  byTitle(title: string): string | null;
}

export interface ValidatedConfig {
  /** Non-secret config, stored as jsonb and returned by the API. */
  config: Record<string, unknown>;
  /** A new secret; `undefined` keeps the stored one (PATCH without a token). */
  secret?: string;
}

export interface SourceProvider {
  id: string;
  label: string;
  /** True when every run needs an uploaded file (and so can never be scheduled). */
  upload: boolean;
  /** True when the provider requires a secret (an API token). */
  needsSecret: boolean;
  /**
   * Validate a create/PATCH body. `previous` is the stored config on PATCH
   * (a partial body merges over it). Throws SourceError(400) on bad input.
   */
  validateConfig(
    raw: Record<string, unknown>,
    previous: Record<string, unknown> | null,
    env: ProviderEnv,
  ): Promise<ValidatedConfig>;
  /** One page of items. `cursor` is null on the first call. */
  pull(
    config: Record<string, unknown>,
    secret: string | null,
    cursor: string | null,
    env: ProviderEnv,
  ): Promise<PullPage>;
  /** The item's body as Markdown (no frontmatter; the runner adds it). */
  toMarkdown(item: SourceItem, links: LinkIndex, gaps: Map<string, number>): string;
}
