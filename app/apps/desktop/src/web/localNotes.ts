// The Mac app's notes on disk, as the browser shell's screens see them.
//
// In a tab there is no folder: a note's Y.Doc is cached in IndexedDB
// (`./docCache`) and its images come from the server's blob store. In the Mac
// app the server vault has a FOLDER on this Mac (the one the classic app binds
// per vault, `store.ts readOrgVaults`), kept equal to the server by the
// classic sync engine (`lib/sync/docSession.ts`). This module is the seam
// between the two: `LiveNote` asks it for the open note, and when the note is
// in that folder it gets the desktop's own `NoteBridge` doc, so every edit
// lands in the `.md` file, the note opens offline from SQLite + the file, and
// local images draw from the folder.
//
// Nothing here is drawn. `./localVault.ts` is the Tauri implementation; a tab
// provides none (`useLocalNotes()` is null), and every caller keeps its
// browser behaviour.

import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import type { DocSync, SyncStatus, AccessRecheckReason } from "../lib/sync/syncManager";

/** Where this Mac's folder for one vault stands. */
export type LocalVaultState = "none" | "opening" | "ready" | "error";

export interface LocalVaultInfo {
  state: LocalVaultState;
  /** The folder's absolute path on this Mac, once known. */
  path: string | null;
  /** Why it is `error`, in plain words. */
  error?: string;
}

export const NO_LOCAL_VAULT: LocalVaultInfo = { state: "none", path: null };

/** One note open from the folder: the bridge's doc, its provider and undo. */
export interface LocalOpenedNote {
  doc: Y.Doc;
  text: Y.Text;
  sync: DocSync;
  undo: Y.UndoManager;
  /** The note's path in the folder (vault-relative). */
  relPath: string;
  /**
   * Called once if the bridge goes away under the open note (a teammate
   * renamed or deleted it, the vault was switched or signed out): reopen.
   */
  onLost(cb: () => void): void;
  /** Close it (flushes the pending `.md` write). Safe to call more than once. */
  close(): void;
}

export interface LocalAttachments {
  /** Every attachment path in the folder (vault-relative) with its size. */
  list(): Promise<Array<{ path: string; size: number }>>;
  /** The URL the webview draws a folder file from (`asset:`). */
  url(relPath: string): string;
  /** Called when files under `attachments/` changed. Returns the unsubscribe. */
  onChange(cb: () => void): () => void;
}

export interface LocalNotes {
  /** Start (or keep) this vault's folder and its sync. Idempotent. */
  attach(orgId: string): void;
  /** Stop everything (sign-out). */
  /** Stops the folder's sync and closes the open note (its last write lands first). */
  detach(): Promise<void>;
  /** The folder for `orgId`, as last known. */
  info(orgId: string | null): LocalVaultInfo;
  subscribe(cb: () => void): () => void;
  /**
   * Open a note from the folder, or null when it is not there (no folder,
   * another vault, not mapped yet): the caller then uses the browser path.
   * `cancelled` is polled at each step; a cancelled open closes what it opened.
   */
  open(input: {
    orgId: string;
    vaultId: string;
    docId: string;
    onStatus: (status: SyncStatus) => void;
    onAccessRecheck: (reason: AccessRecheckReason) => void;
    cancelled: () => boolean;
  }): Promise<LocalOpenedNote | null>;
  /** The folder's attachments for a vault, or null when it has no folder here. */
  attachments(vaultId: string): LocalAttachments | null;
}

export const LocalNotesContext = createContext<LocalNotes | null>(null);

/** The Mac app's folder seam, or null in a browser tab. */
export function useLocalNotes(): LocalNotes | null {
  return useContext(LocalNotesContext);
}

/**
 * The folder for one vault on this Mac. Starts it (and its sync) when the
 * shell has one; in a tab it is always `none` and does nothing.
 */
export function useLocalVault(orgId: string | null): LocalVaultInfo & { absPath: (rel: string) => string | null } {
  const local = useLocalNotes();
  useEffect(() => {
    if (local && orgId) local.attach(orgId);
  }, [local, orgId]);
  const info = useSyncExternalStore(
    (cb) => (local ? local.subscribe(cb) : () => {}),
    () => (local ? local.info(orgId) : NO_LOCAL_VAULT),
  );
  return { ...info, absPath: (rel) => absolutePath(info.path, rel) };
}

/** `root + "/" + rel`, or null without a root. */
export function absolutePath(root: string | null, rel: string): string | null {
  if (!root) return null;
  const clean = rel.replace(/^\/+/, "");
  return clean ? `${root.replace(/\/+$/, "")}/${clean}` : root.replace(/\/+$/, "") || "/";
}

// ---- The grant a note opens with -------------------------------------------
//
// A browser note is read-only until the server confirms an edit grant, and
// never editable offline: its only copy is a cache the person may lose the
// right to. A note in the Mac's folder is the person's own file, which the
// classic app has always let them edit offline. The middle ground: a note
// opens editable before the server answers ONLY if the server's last word on
// it, for this person, was edit. A note never confirmed (or last seen
// view-only) waits for the server like a tab does.

export const GRANT_MEMORY_KEY = "noam.mac.lastGrant";
/** Oldest entries go first past this many notes. */
export const GRANT_MEMORY_MAX = 2000;

export type RememberedGrant = "edit" | "view" | "none";

export interface GrantStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function grantKey(userId: string, docId: string): string {
  return `${userId}\u0000${docId}`;
}

function readGrants(storage: GrantStorage | null): Array<[string, RememberedGrant]> {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(GRANT_MEMORY_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter(
          (e): e is [string, RememberedGrant] =>
            Array.isArray(e) && typeof e[0] === "string" && (e[1] === "edit" || e[1] === "view" || e[1] === "none"),
        )
      : [];
  } catch {
    return [];
  }
}

/** The server's last confirmed grant on this note for this person, if any. */
export function rememberedGrant(storage: GrantStorage | null, userId: string, docId: string): RememberedGrant | null {
  const key = grantKey(userId, docId);
  return readGrants(storage).find(([k]) => k === key)?.[1] ?? null;
}

/** Remember a grant the server confirmed (newest last, capped). */
export function rememberGrant(storage: GrantStorage | null, userId: string, docId: string, grant: RememberedGrant): void {
  if (!storage) return;
  const key = grantKey(userId, docId);
  const rows = readGrants(storage).filter(([k]) => k !== key);
  rows.push([key, grant]);
  try {
    storage.setItem(GRANT_MEMORY_KEY, JSON.stringify(rows.slice(-GRANT_MEMORY_MAX)));
  } catch {
    /* quota: a convenience only */
  }
}

/** The grant a folder note opens with, before the server has answered. */
export function initialLocalGrant(remembered: RememberedGrant | null): "edit" | "unknown" {
  return remembered === "edit" ? "edit" : "unknown";
}

/** The grant worth remembering from a `DocSync` status (transport states say nothing). */
export function grantToRemember(status: SyncStatus, readOnly: boolean): RememberedGrant | null {
  if (status === "synced") return readOnly ? "view" : "edit";
  if (status === "read-only") return "view";
  if (status === "no-access" || status === "deleted") return "none";
  return null;
}

/** `localStorage`, or null where it cannot be used. */
export function browserGrantStorage(): GrantStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
