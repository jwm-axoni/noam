// Images and attachments in a note, in the browser (W5).
//
// A note embeds an attachment by its vault path (`![](/attachments/ab12.png)`,
// the same `src` the desktop writes). On the desktop that path becomes an
// `asset:` URL into the vault folder (`lib/fileTypes/assetResolver.ts`
// `resolveVaultAsset`). A browser has no vault folder: the bytes live in the
// vault's blob store, so here the SAME path resolves to `GET /api/blobs/:id`,
// same origin, sent with the session cookie. Everything else (the image widget,
// the PDF and media embeds, live preview) is the desktop's, unchanged: the
// editor factory takes the resolver as its `resolveAsset` option, and each host
// passes its own.
//
// Which blob a path names comes from `GET /api/vaults/:id/blobs`, which lists
// only the blobs this person may read: the same predicate the download route
// enforces. A path with no listed blob never becomes a request, so an
// attachment someone may not read is never fetched, and nothing about it (not
// its id, size or stored name) reaches the page.

import type { ApiClient, BlobMeta } from "../lib/api";
import { prepareAttachment } from "../lib/attachments";
import { resolveVaultReference } from "../lib/fileTypes/assetResolver";
import { isSafeAttachmentRelPath, mimeForPath } from "../lib/sync/attachments";
import { coverUploadPath } from "./coverModel";

/**
 * What an embed resolves to when there is nothing this person may load: an
 * empty `data:` URL. The image widget shows its existing "Couldn't load"
 * state, the same one the desktop shows for a missing file, and no request
 * leaves the page.
 */
export const UNAVAILABLE_ASSET = "data:,";

/** URLs a browser can load as they are (the desktop's list minus `asset:` / `tauri:`). */
const LOADABLE_SCHEME = /^(https?:|data:|blob:)/i;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The download route for one blob, relative to the server's origin. */
export function blobPath(id: string): string {
  return `/api/blobs/${encodeURIComponent(id)}`;
}

/**
 * Bytes for one blob, for a host whose page is NOT served by the server: the
 * Mac app's webview has no session cookie for the server's origin, so a plain
 * `<img src="/api/blobs/…">` would neither reach the server nor carry the
 * bearer token. There, each blob is fetched once with the token and drawn from
 * an object URL. A tab sets no loader and keeps the plain route.
 */
/**
 * Fetches one blob with the host's own credentials. Give the response's
 * `type` when there is one: an object URL is drawn by its Blob's type, and
 * an SVG with none is not an image to the browser.
 */
export type BlobLoader = (id: string) => Promise<Uint8Array | { bytes: Uint8Array; type: string }>;

let blobLoader: BlobLoader | null = null;
const objectUrls = new Map<string, string>();
const loadingBlobs = new Set<string>();
// id → when its fetch failed; it is tried again after BLOB_RETRY_MS, so one
// dropped connection does not leave an image broken until the next launch.
const failedBlobs = new Map<string, number>();
export const BLOB_RETRY_MS = 30_000;
const blobListeners = new Set<() => void>();

/** Install (or with `null` remove) the loader; every cached object URL is let go. */
export function setBlobLoader(next: BlobLoader | null): void {
  blobLoader = next;
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
  loadingBlobs.clear();
  failedBlobs.clear();
}

/**
 * The type an object URL may carry: media only. A blob's stored type is the
 * uploader's word, and a `text/html` object URL opened as a page would run in
 * the app's own origin, so anything else is left untyped. (SVG is safe here:
 * an `<img>` never runs its scripts.)
 */
export function drawableType(type: string): string {
  const t = type.trim().toLowerCase();
  return /^(image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf)$/.test(t)
    ? t
    : "";
}

/** Called each time a loader fetch settles, so the embeds that were "Loading…" redraw. */
export function onBlobSettled(listener: () => void): () => void {
  blobListeners.add(listener);
  return () => blobListeners.delete(listener);
}

/**
 * What an embed's `src` is for one blob: the download route in a tab; with a
 * loader, its object URL once fetched, `""` (the widget's "Loading image…")
 * while it is on the way, and the unavailable `data:` URL after a failure.
 */
export function blobUrl(id: string): string {
  if (!blobLoader) return blobPath(id);
  const hit = objectUrls.get(id);
  if (hit) return hit;
  const failedAt = failedBlobs.get(id);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < BLOB_RETRY_MS) return UNAVAILABLE_ASSET;
    failedBlobs.delete(id);
  }
  if (!loadingBlobs.has(id)) {
    loadingBlobs.add(id);
    const loader = blobLoader;
    loader(id)
      .then(
        (bytes) => {
          if (blobLoader !== loader) return;
          const file = bytes instanceof Uint8Array ? { bytes, type: "" } : bytes;
          objectUrls.set(id, URL.createObjectURL(new Blob([file.bytes as BlobPart], { type: drawableType(file.type) })));
        },
        () => {
          if (blobLoader === loader) failedBlobs.set(id, Date.now());
        },
      )
      .finally(() => {
        if (blobLoader !== loader) return;
        loadingBlobs.delete(id);
        for (const l of [...blobListeners]) l();
      });
  }
  return "";
}

/**
 * `relPath → blob id` for the blobs this person may read. A blob without a
 * path cannot be embedded by one, so it is left out; when two rows share a
 * path the first listed wins.
 */
export function indexBlobs(blobs: readonly BlobMeta[]): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const b of blobs) {
    const path = b.relPath?.replace(/^\/+/, "");
    if (path && !byPath.has(path)) byPath.set(path, b.id);
  }
  return byPath;
}

export type WebAssetResolution =
  | { kind: "url"; url: string }
  /** A vault path, but the blob list has not answered yet. */
  | { kind: "pending"; path: string }
  /** A vault path with no blob this person may read. */
  | { kind: "missing"; path: string }
  /** Nothing loadable (empty, an `asset:` URL, a path escaping the vault). */
  | { kind: "none" };

/**
 * Resolve one embed `src` from the note at `documentPath`. Pure: `index` is
 * `null` until the blob list has loaded.
 */
export function resolveWebAsset(input: {
  index: ReadonlyMap<string, string> | null;
  documentPath: string;
  source: string;
}): WebAssetResolution {
  const { index, documentPath, source } = input;
  if (!source) return { kind: "none" };
  if (LOADABLE_SCHEME.test(source)) return { kind: "url", url: source };
  if (ANY_SCHEME.test(source)) return { kind: "none" };
  const reference = resolveVaultReference({ documentPath, source });
  if (!reference) return { kind: "none" };
  if (!index) return { kind: "pending", path: reference.path };
  const id = index.get(reference.path);
  return id ? { kind: "url", url: blobUrl(id) } : { kind: "missing", path: reference.path };
}

/** The `src` the image widget gets for a resolution. */
export function assetSrc(resolution: WebAssetResolution): string {
  switch (resolution.kind) {
    case "url":
      return resolution.url;
    case "pending":
      return ""; // the widget's "Loading image…" until the list answers
    default:
      return UNAVAILABLE_ASSET;
  }
}

/**
 * How long to wait before asking for the blob list again when an embed names
 * a path the list does not have. A just-pasted image (here or by a teammate)
 * is listed for a scoped reader only once the server has indexed the note
 * that embeds it (a 2 s debounce), so a miss is usually a matter of seconds.
 */
export const BLOB_RELIST_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/**
 * One note's view of the vault's blob store: resolves embeds for the editor,
 * and asks the server again (with backoff) when an embed names a path it does
 * not know yet. `onChange` fires when a re-list makes a missed path
 * resolvable, so the host can redraw the embeds.
 */
export class WebAssetIndex {
  private index: Map<string, string> | null = null;
  /** Byte size per readable blob path (a file card's "19 KB"). */
  private sizes = new Map<string, number>();
  private readonly misses = new Set<string>();
  /** Misses the current backoff run is waiting on; a new one restarts it. */
  private readonly retrying = new Set<string>();
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private destroyed = false;

  /**
   * The Mac app's folder for this vault (`./localNotes`): a path that is a
   * file there is drawn from the folder, so a note's images show offline and
   * without a download. Everything else still resolves through the blob list.
   */
  private localFiles: Map<string, number> | null = null;
  private unsubscribeLocal: (() => void) | null = null;

  constructor(
    private readonly deps: {
      list: () => Promise<BlobMeta[]>;
      onChange: () => void;
      local?: {
        list: () => Promise<Array<{ path: string; size: number }>>;
        url: (relPath: string) => string;
        onChange?: (cb: () => void) => () => void;
      } | null;
      delaysMs?: readonly number[];
      setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimeout?: (t: ReturnType<typeof setTimeout>) => void;
    },
  ) {}

  private unsubscribeBlobs: (() => void) | null = null;

  /** Has the first list answered? */
  get loaded(): boolean {
    return this.index !== null;
  }

  /** The folder copy of an embed, when the Mac app has one for its path. */
  private localUrl(documentPath: string, source: string): string | null {
    const local = this.deps.local;
    if (!local || !this.localFiles || !source || LOADABLE_SCHEME.test(source) || ANY_SCHEME.test(source)) return null;
    const reference = resolveVaultReference({ documentPath, source });
    if (!reference || !this.localFiles.has(reference.path)) return null;
    const url = local.url(reference.path);
    return url ? `${url}${reference.decoration}` : null;
  }

  /** `resolveAsset` for the editor of the note at `documentPath`. */
  resolve(documentPath: string, source: string): string {
    const onDisk = this.localUrl(documentPath, source);
    if (onDisk) return onDisk;
    const resolution = resolveWebAsset({ index: this.index, documentPath, source });
    if (resolution.kind === "missing") this.noteMiss(resolution.path);
    return assetSrc(resolution);
  }

  /**
   * The server path of the blob an attachment link names (`/api/blobs/…`),
   * for "Open", whatever the host draws embeds from; null when it names none
   * this person may read.
   */
  attachmentPath(documentPath: string, source: string): string | null {
    if (!this.index) return null;
    const reference = resolveVaultReference({ documentPath, source });
    const id = reference ? this.index.get(reference.path) : undefined;
    if (reference && !id) this.noteMiss(reference.path);
    return id ? blobPath(id) : null;
  }

  /**
   * What a file card may say about an embed: its size, only for a blob this
   * person may read (the same list `resolve` uses), else null.
   */
  info(documentPath: string, source: string): { size: number } | null {
    if (this.localUrl(documentPath, source)) {
      const reference = resolveVaultReference({ documentPath, source });
      const size = reference ? this.localFiles?.get(reference.path) : undefined;
      if (size !== undefined) return { size };
    }
    const resolution = resolveWebAsset({ index: this.index, documentPath, source });
    if (resolution.kind !== "url") return null;
    const reference = resolveVaultReference({ documentPath, source });
    const size = reference ? this.sizes.get(reference.path) : undefined;
    return size === undefined ? null : { size };
  }

  /** Read the folder's attachment list (again); redraws when it changed what resolves. */
  private loadLocal(): Promise<void> {
    const local = this.deps.local;
    if (!local) return Promise.resolve();
    this.unsubscribeLocal ??= local.onChange?.(() => void this.loadLocal()) ?? null;
    return local.list().then(
      (files) => {
        if (this.destroyed) return;
        const next = new Map(files.map((f) => [f.path, f.size] as const));
        const prev = this.localFiles;
        this.localFiles = next;
        const changed = !prev || prev.size !== next.size || [...next.keys()].some((p) => !prev.has(p));
        if (changed) this.deps.onChange();
      },
      () => {
        // No folder list: every embed resolves through the server, as in a tab.
      },
    );
  }

  /** Fetch the list (again). Resolves once it has answered or failed. */
  load(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    void this.loadLocal();
    // A host that fetches blobs itself redraws as each one lands.
    this.unsubscribeBlobs ??= onBlobSettled(() => {
      if (!this.destroyed) this.deps.onChange();
    });
    this.inflight ??= this.deps
      .list()
      .then(
        (blobs) => {
          if (this.destroyed) return;
          const firstLoad = this.index === null;
          const next = indexBlobs(blobs);
          this.sizes = new Map(
            blobs.flatMap((b) => {
              const p = b.relPath?.replace(/^\/+/, "");
              return p && next.get(p) === b.id ? [[p, b.size] as const] : [];
            }),
          );
          const found = [...this.misses].some((p) => next.has(p));
          this.index = next;
          for (const p of [...this.misses]) if (next.has(p)) this.misses.delete(p);
          // The first answer always redraws: every embed was "Loading…".
          if (firstLoad || found) this.deps.onChange();
        },
        () => {
          // A failed list keeps what we had. The first one leaves every
          // embed unavailable rather than "Loading…" forever.
          if (this.destroyed || this.index) return;
          this.index = new Map();
          this.deps.onChange();
        },
      )
      .finally(() => {
        this.inflight = null;
        if (!this.destroyed && this.misses.size > 0) this.schedule();
      });
    return this.inflight;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeLocal?.();
    this.unsubscribeLocal = null;
    this.unsubscribeBlobs?.();
    this.unsubscribeBlobs = null;
    if (this.timer) (this.deps.clearTimeout ?? clearTimeout)(this.timer);
    this.timer = null;
  }

  private noteMiss(path: string): void {
    if (this.misses.has(path)) return;
    this.misses.add(path);
    if (!this.retrying.has(path)) {
      // A path we have not been waiting for: start the backoff over for it.
      this.attempt = 0;
      if (this.timer) (this.deps.clearTimeout ?? clearTimeout)(this.timer);
      this.timer = null;
    }
    if (!this.inflight) this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.destroyed || !this.index) return;
    const delays = this.deps.delaysMs ?? BLOB_RELIST_DELAYS_MS;
    if (this.attempt >= delays.length) return;
    for (const p of this.misses) this.retrying.add(p);
    const delay = delays[this.attempt++];
    this.timer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.timer = null;
      void this.load();
    }, delay);
  }
}

/**
 * The browser's `saveAttachment` for image paste and drop: the desktop's own
 * naming (`lib/attachments.ts` `prepareAttachment`, content-hashed under
 * `attachments/`), uploaded to the vault's blob store instead of written to
 * disk. Returns the `src` to embed. When the server already holds the same
 * bytes under another attachment path it answers with that row, and the embed
 * names that path, so it resolves for every reader.
 */
export async function uploadWebAttachment(
  api: Pick<ApiClient, "uploadBlob">,
  vaultId: string,
  bytes: Uint8Array,
  ext: string,
): Promise<string> {
  const prepared = await prepareAttachment(bytes, ext);
  const meta = await api.uploadBlob({
    vaultId,
    relPath: prepared.relPath,
    bytes: prepared.bytes,
    mime: mimeForPath(prepared.relPath),
    fileName: prepared.relPath.slice(prepared.relPath.lastIndexOf("/") + 1),
  });
  const stored = meta.relPath && isSafeAttachmentRelPath(meta.relPath) ? meta.relPath : prepared.relPath;
  // Encoded per segment: a stored `attachments/photo#1.png` embedded raw would
  // read `#1.png` as a fragment (and `?` as a query, a space as the end of the
  // link). The resolver decodes each segment back (`resolveVaultReference`).
  return `/${stored.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * The browser's `importImage` for pasted web images: the server fetches the
 * image (SSRF-guarded) and stores it under the same content-hash name an
 * upload gets; the embed then names that vault path. Throws when the server
 * refuses, and the paste keeps its remote link.
 */
export async function importWebImage(
  api: Pick<ApiClient, "importBlobFromUrl">,
  vaultId: string,
  url: string,
): Promise<string> {
  const meta = await api.importBlobFromUrl({ vaultId, url });
  if (!meta.relPath || !isSafeAttachmentRelPath(meta.relPath)) {
    throw new Error("The server stored the image without an attachment path");
  }
  return `/${meta.relPath.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * A cover image the person chose: the attachment upload above, stored as
 * `attachments/cover-<hash>.<ext>` so the cover gallery can find it again
 * (`coverModel.ts recentCoverImages`). Returns the rooted `src`, like
 * `uploadWebAttachment` (the same bytes already stored under another path
 * come back as that path).
 */
export async function uploadCoverImage(
  api: Pick<ApiClient, "uploadBlob">,
  vaultId: string,
  bytes: Uint8Array,
  ext: string,
): Promise<string> {
  const prepared = await prepareAttachment(bytes, ext);
  const relPath = coverUploadPath(prepared.relPath);
  const meta = await api.uploadBlob({
    vaultId,
    relPath,
    bytes: prepared.bytes,
    mime: mimeForPath(relPath),
    fileName: relPath.slice(relPath.lastIndexOf("/") + 1),
  });
  const stored = meta.relPath && isSafeAttachmentRelPath(meta.relPath) ? meta.relPath : relPath;
  return `/${stored.split("/").map(encodeURIComponent).join("/")}`;
}
