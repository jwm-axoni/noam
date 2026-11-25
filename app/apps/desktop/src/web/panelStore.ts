// Feeds the desktop's own panel components (VersionPanel, AccessPanel,
// PresencePanel, the Members section) in the browser build (W5b).
//
// Those components read the shared Zustand store and call `authManager.api`.
// The desktop fills both from its vault folder, registry and keychain token;
// the browser has none of those. So, for the web shell only:
//   - `authManager.api` is pointed at this origin. It holds no token, and the
//     browser sends the HttpOnly session cookie on every same-origin call, so
//     the components' own calls ride the cookie session unchanged;
//   - the store is given what the components read (session with the open
//     vault active, members, pending invitations, the lock overlay, the open
//     note, the presence roster), loaded through the W5a `webPanelApi`
//     adapters;
//   - the few store ACTIONS whose desktop bodies read the sync registry or the
//     disk vault (`refreshLocks`, `refreshVault`, the version-history trio) are
//     replaced by adapter-backed ones with the same contract.
// Nothing here runs on the desktop: only `WebApp` calls it.

import type { Invitation, Member, NoteVersion, SessionInfo, Share } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import type { VaultPeer } from "../lib/presence/roster";
import { useStore } from "../store";
import { canManageVault } from "./drawer";
import type { WebPanelApi } from "./panelApi";

export interface WebPanelVault {
  /** The note collection (`vaults.id`). */
  id: string;
  organizationId: string;
}

export interface WebPanelNote {
  docId: string;
  path: string;
  title: string;
}

/** The lock overlay split the way `store.refreshLocks` splits it. */
export function splitOverlay(overlay: readonly Share[]): { locks: Share[]; denies: Share[]; lifts: Share[] } {
  return {
    locks: overlay.filter((s) => s.permission === "locked"),
    denies: overlay.filter((s) => s.permission === "denied"),
    lifts: overlay.filter((s) => s.permission === "edit"),
  };
}

export function pendingOnly(invitations: readonly Invitation[]): Invitation[] {
  return invitations.filter((i) => i.status === "pending");
}

/** Which vault the store currently describes; late answers for another are dropped. */
let boundVault: WebPanelVault | null = null;

/**
 * Bind the store to one signed-in session and vault. Re-callable on a vault
 * switch; returns a promise for the first roster + overlay load.
 */
export async function bindWebPanelStore(input: {
  panelApi: WebPanelApi;
  origin: string;
  session: SessionInfo;
  vault: WebPanelVault;
}): Promise<{ role: string | null }> {
  const { panelApi, origin, session, vault } = input;
  boundVault = vault;
  // Owner/admin: the join code and pending invitations are theirs to read (a
  // member asking would only collect 403s).
  let canManage = false;
  authManager.api.setBaseUrl(origin);
  const current = () => boundVault?.id === vault.id && boundVault.organizationId === vault.organizationId;

  const refreshLocks = async () => {
    try {
      const overlay = await panelApi.access.overlay(vault.id);
      if (current()) useStore.setState(splitOverlay(overlay));
    } catch (e) {
      console.warn("[locks] refresh failed", e);
      if (current()) useStore.setState({ locks: [], denies: [], lifts: [] });
    }
  };
  const refreshVault = async () => {
    const [members, invitations] = await Promise.all([
      panelApi.access.members(vault.organizationId).catch(() => [] as Member[]),
      canManage
        ? panelApi.invites.pending(vault.organizationId).catch(() => [] as Invitation[])
        : Promise.resolve([] as Invitation[]),
    ]);
    if (current()) useStore.setState({ members, pendingInvitations: pendingOnly(invitations) });
  };

  useStore.setState({
    // The open vault is the session's active one, as the desktop's vault
    // switch makes it (the Members section and invitations read it).
    session: { ...session, activeOrganizationId: vault.organizationId },
    serverUrl: origin,
    syncEnabled: true,
    members: [],
    pendingInvitations: [],
    locks: [],
    denies: [],
    lifts: [],
    vaultPresence: [],
    versionPanelDocId: null,
    noteVersions: null,
    versionPreview: null,
    refreshLocks,
    refreshVault,
    openVersionPanel: async (docId: string) => {
      useStore.setState({ versionPanelDocId: docId, noteVersions: null, versionPreview: null });
      const versions = await panelApi.versions.list(docId);
      if (useStore.getState().versionPanelDocId === docId) useStore.setState({ noteVersions: versions });
    },
    previewVersion: async (versionId: number) => {
      const docId = useStore.getState().versionPanelDocId;
      if (!docId) return;
      try {
        const v = await panelApi.versions.preview(docId, versionId);
        if (useStore.getState().versionPanelDocId !== docId) return;
        useStore.setState({ versionPreview: { versionId, content: v.content } });
      } catch (e) {
        console.warn("[versions] preview failed", e);
        if (useStore.getState().versionPreview?.versionId === versionId) useStore.setState({ versionPreview: null });
      }
    },
    revertToVersion: async (versionId: number) => {
      const docId = useStore.getState().versionPanelDocId;
      if (!docId) throw new Error("No note is open.");
      useStore.setState({ versionPreview: null });
      const { versions } = await panelApi.versions.restore(docId, versionId);
      if (useStore.getState().versionPanelDocId === docId) useStore.setState({ noteVersions: versions as NoteVersion[] });
    },
  });

  // The server's active organization decides which vault `GET /orgs/join-code`
  // answers for, so a manager's is set (and the code made) before People mounts.
  const members = await panelApi.access.members(vault.organizationId).catch(() => [] as Member[]);
  const role = members.find((m) => m.userId === session.user.id)?.role ?? null;
  canManage = canManageVault(role);
  if (canManage) await panelApi.invites.joinCode(vault.organizationId).catch(() => null);
  await Promise.all([refreshVault(), refreshLocks()]);
  return { role };
}

/** The open note, as `useOpenNoteDocId` (People → "In this note") reads it. */
export function setWebPanelNote(note: WebPanelNote | null): void {
  useStore.setState({
    openNote: note ? { path: note.path, id: note.docId, title: note.title } : null,
    docIdByPath: note ? { [note.path]: note.docId } : {},
  });
}

export function setWebPresence(peers: VaultPeer[]): void {
  useStore.setState({ vaultPresence: peers });
}

/** Sign-out: nothing of this person may stay in the store for the next one. */
export function unbindWebPanelStore(): void {
  boundVault = null;
  useStore.setState({
    session: null,
    members: [],
    pendingInvitations: [],
    locks: [],
    denies: [],
    lifts: [],
    vaultPresence: [],
    openNote: null,
    docIdByPath: {},
    versionPanelDocId: null,
    noteVersions: null,
    versionPreview: null,
  });
}
