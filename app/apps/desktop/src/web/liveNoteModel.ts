// Decisions for the browser's live note (W3). Pure, so the provider's callback
// order cannot quietly change what the person can do or is told.
//
// The network half is the desktop's own `DocSync` (`lib/sync/syncManager.ts`),
// the same class (the web only passes its optional `onAccessRecheck` hook,
// which the desktop leaves unset): same doc name `vault:<vaultId>/note:<docId>`, same per-(re)connect
// token function over `POST /api/sync-token` (here with the cookie session),
// same readOnly-from-the-grant, same reconnect-with-a-fresh-token when the
// server kicks the doc in-band (a share downgrade calls `disconnectDoc`). What
// the web skips is the disk bridge: the Y.Doc is cached in IndexedDB instead
// (`./docCache`).

import type * as Y from "yjs";
import type { ApiClient } from "../lib/api";
import { DocSync, type SyncStatus } from "../lib/sync/syncManager";
import type { DocCacheBinding } from "./docCache";
import type { NoteLoadState } from "./noteLoad";

// No seed step. The desktop's split-brain rule (`sync/startup.ts`
// `decideSeed`) governs seeding a doc from a markdown FILE after the server
// pull. The browser has no file: its only local state is the cached CRDT
// (`./docCache`), which is the server's own history plus this browser's edits,
// so applying it is a merge that cannot duplicate text. There is nothing here
// that could ever seed, so the web calls no seed decision at all.

/**
 * What this person may do with the open note, as far as the client knows.
 * - `unknown`: before the first token mint answers. Read-only, unbound view.
 * - `edit` / `view`: the last grant the server confirmed.
 * - `rechecking`: the server put an edit grant in question (an in-band kick
 *   after a share change, a refused token, an ACL announcement) and a re-mint
 *   is under way. The bound editor stays on screen but takes no keystrokes,
 *   so nothing typed in that gap can land in the doc or the cache of a user
 *   who is being downgraded.
 * - `none`: the server refused this person.
 */
export type WebGrant = "unknown" | "edit" | "view" | "rechecking" | "none";

/** Only a confirmed edit grant takes keystrokes. */
export function grantEditable(grant: WebGrant): boolean {
  return grant === "edit";
}

/** Whether the view is bound to the Y.Text (edit, and an edit grant under recheck). */
export function grantBound(grant: WebGrant): boolean {
  return grant === "edit" || grant === "rechecking";
}

/**
 * Fold one `DocSync` status into the grant. A grant is a property of the
 * token, so transport states (connecting, offline, error) keep the last one:
 * an editor that loses its NETWORK stays editable, and those edits merge on
 * reconnect. A server-initiated recheck is a separate event ({@link
 * grantOnRecheck}); this only resolves it, when the re-mint's connection
 * syncs (`synced` / `read-only`) or is refused (`no-access`).
 */
export function nextGrant(prev: WebGrant, status: SyncStatus, readOnly: boolean): WebGrant {
  switch (status) {
    case "no-access":
    case "deleted":
      return "none";
    case "read-only":
      return "view";
    case "synced":
      return readOnly ? "view" : "edit";
    default:
      return prev;
  }
}

/**
 * `DocSync.onAccessRecheck`: the server has questioned the grant. An editor
 * stops taking keystrokes until the re-mint answers; any other grant is
 * already read-only (or gone) and stays as it is.
 */
export function grantOnRecheck(prev: WebGrant): WebGrant {
  return prev === "edit" ? "rechecking" : prev;
}

/**
 * The cache side of a grant: a `none` grant means the server says this
 * person may not read the note, so the browser keeps no copy of it. Resolves
 * with what it did.
 */
export async function applyGrantToCache(
  grant: WebGrant,
  binding: Pick<DocCacheBinding, "discard"> | null,
): Promise<"dropped" | "kept"> {
  if (grant !== "none" || !binding) return "kept";
  await binding.discard();
  return "dropped";
}

/**
 * What the note area shows. Text painted from the cache or an earlier sync
 * stays on screen through a disconnect; only a note that has nothing to show
 * says it could not load.
 */
export function liveLoadState(status: SyncStatus, hasContent: boolean): NoteLoadState {
  if (status === "no-access" || status === "deleted") return "no-access";
  if (status === "too-large") return "error";
  if (status === "synced" || status === "read-only" || hasContent) return "ready";
  if (status === "connecting") return "loading";
  return "error"; // offline / error with nothing cached
}

/** The provider for one note: the desktop's `DocSync`, over the cookie session. */
export function createWebDocSync(opts: {
  api: ApiClient;
  doc: Y.Doc;
  vaultId: string;
  docId: string;
  onStatus: (status: SyncStatus) => void;
  onAccessRecheck: () => void;
}): DocSync {
  return new DocSync({
    api: opts.api,
    doc: opts.doc,
    vaultId: opts.vaultId,
    docId: opts.docId,
    onStatus: opts.onStatus,
    onAccessRecheck: opts.onAccessRecheck,
  });
}
