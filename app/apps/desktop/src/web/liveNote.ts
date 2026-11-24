// Decisions for the browser's live note (W3). Pure, so the provider's callback
// order cannot quietly change what the person can do or is told.
//
// The network half is the desktop's own `DocSync` (`lib/sync/syncManager.ts`),
// unchanged: same doc name `vault:<vaultId>/note:<docId>`, same per-(re)connect
// token function over `POST /api/sync-token` (here with the cookie session),
// same readOnly-from-the-grant, same reconnect-with-a-fresh-token when the
// server kicks the doc in-band (a share downgrade calls `disconnectDoc`). What
// the web skips is the disk bridge: the Y.Doc is cached in IndexedDB instead
// (`./docCache`).

import type * as Y from "yjs";
import type { ApiClient } from "../lib/api";
import { decideSeed, type StartupDecision } from "../lib/sync/startup";
import { DocSync, type SyncStatus } from "../lib/sync/syncManager";
import type { NoteLoadState } from "./noteLoad";

/**
 * What this person may do with the open note, as far as the client knows.
 * `unknown` until the first token mint answers: the editor stays read-only
 * until then, so nothing typed can race a view-only grant.
 */
export type WebGrant = "unknown" | "edit" | "view" | "none";

/**
 * Fold one `DocSync` status into the grant. A grant is a property of the
 * token, so transport states (connecting, offline, error) keep the last one:
 * an editor that goes offline stays editable, and those edits merge on
 * reconnect. A re-mint after an in-band kick reports `read-only` (downgraded)
 * or `no-access` (revoked), which is what flips a live editor.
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

/**
 * The split-brain rule (`decideSeed`) as the browser applies it. The web has
 * no markdown file, so there is never anything to seed a doc from: the only
 * local state is the cached CRDT, which merges with the server's history
 * rather than overwriting it. Whatever the doc holds, the answer is never
 * `seed-from-file`.
 */
export function decideWebSeed(serverSynced: boolean, docEmpty: boolean): StartupDecision {
  return decideSeed({ signedIn: true, serverSynced, docEmpty, fileHasContent: false });
}

/** The provider for one note: the desktop's `DocSync`, over the cookie session. */
export function createWebDocSync(opts: {
  api: ApiClient;
  doc: Y.Doc;
  vaultId: string;
  docId: string;
  onStatus: (status: SyncStatus) => void;
}): DocSync {
  return new DocSync({
    api: opts.api,
    doc: opts.doc,
    vaultId: opts.vaultId,
    docId: opts.docId,
    onStatus: opts.onStatus,
  });
}
