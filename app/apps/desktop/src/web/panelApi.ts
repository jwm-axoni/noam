// The server calls behind the version history, Access and invite surfaces,
// for the browser build (W5).
//
// The desktop components make these calls through `authManager.api` (a bearer
// client) and the store. The web shell has no keychain token: its `ApiClient`
// rides the same-origin session cookie (`cookieSession: true`). Every call
// here is an existing `lib/api.ts` method, unchanged; this module only fixes
// the few places where a component leans on desktop state the web shell does
// not keep:
//   - the join code is served for the session's ACTIVE vault, which the
//     desktop store sets on vault switch; here the caller names the vault and
//     it is made active first;
//   - a version list that cannot load reads as "no versions", as the store's
//     `openVersionPanel` does, and a restore re-reads the list, as the store's
//     `revertToVersion` does (a restore records a version of its own);
//   - an invitation is created for a named vault rather than the active one.
//
// Where these open in the web shell is a layout decision still to be made
// (W5 Part B), so nothing here is wired into it yet.

import type {
  AccessResolution,
  AccessTreeResponse,
  ApiClient,
  Invitation,
  Member,
  NoteVersion,
  Permission,
  Share,
  TeamAccess,
  TeamAccessMode,
  TeamAccessResult,
} from "../lib/api";

export type ShareResource = "folder" | "file";

export interface WebVersionsApi {
  /** Newest first, without content. A failure reads as no versions. */
  list(docId: string): Promise<NoteVersion[]>;
  /** One version's markdown, the preview overlay's payload. */
  preview(docId: string, versionId: number): Promise<{ versionId: number; content: string }>;
  /** Restore as a forward CRDT edit (needs edit), then the refreshed list. */
  restore(
    docId: string,
    versionId: number,
  ): Promise<{ preRevertVersionId: number | null; versions: NoteVersion[] }>;
}

export interface WebAccessApi {
  teamAccess(orgId: string): Promise<TeamAccess>;
  setTeamAccess(orgId: string, mode: TeamAccessMode): Promise<TeamAccessResult>;
  accessTree(vaultId: string): Promise<AccessTreeResponse>;
  shares(kind: ShareResource, resourceId: string): Promise<Share[]>;
  whoCanAccess(kind: ShareResource, resourceId: string): Promise<AccessResolution>;
  /** Locks, denies and lifts for the whole vault (the sidebar's badges). */
  overlay(vaultId: string): Promise<Share[]>;
  members(orgId: string): Promise<Member[]>;
  /** A per-user grant, lock or deny on one item, or (no `userId`) the team's. */
  setShare(input: {
    kind: ShareResource;
    resourceId: string;
    userId?: string;
    permission: Permission | "locked" | "denied";
  }): Promise<Share>;
  removeShare(shareId: string): Promise<void>;
}

export interface WebInvitesApi {
  invite(orgId: string, email: string, role: "member" | "admin"): Promise<Invitation>;
  pending(orgId: string): Promise<Invitation[]>;
  cancel(invitationId: string): Promise<void>;
  /** The vault's join code (owner/admin; created on first ask). */
  joinCode(orgId: string): Promise<string>;
}

export interface WebPanelApi {
  versions: WebVersionsApi;
  access: WebAccessApi;
  invites: WebInvitesApi;
}

export function webPanelApi(api: ApiClient): WebPanelApi {
  return {
    versions: {
      list: async (docId) => {
        try {
          return await api.listNoteVersions(docId);
        } catch (e) {
          console.warn("[versions] list failed", e);
          return [];
        }
      },
      preview: async (docId, versionId) => {
        const v = await api.getNoteVersion(docId, versionId);
        return { versionId, content: v.content };
      },
      restore: async (docId, versionId) => {
        const { preRevertVersionId } = await api.revertNoteToVersion(docId, versionId);
        let versions: NoteVersion[] = [];
        try {
          versions = await api.listNoteVersions(docId);
        } catch (e) {
          console.warn("[versions] refresh after revert failed", e);
        }
        return { preRevertVersionId, versions };
      },
    },
    access: {
      teamAccess: (orgId) => api.getTeamAccess(orgId),
      setTeamAccess: (orgId, mode) => api.setTeamAccess(orgId, mode),
      accessTree: (vaultId) => api.listAccessTree(vaultId),
      shares: (kind, resourceId) => api.listShares(kind, resourceId),
      whoCanAccess: (kind, resourceId) => api.resolveAccess(kind, resourceId),
      overlay: (vaultId) => api.listVaultLocks(vaultId),
      members: (orgId) => api.listMembers(orgId),
      setShare: ({ kind, resourceId, userId, permission }) =>
        api.createShare({
          resourceType: kind,
          resourceId,
          permission,
          ...(userId ? { principalType: "user" as const, principalId: userId } : { principalType: "org" as const }),
        }),
      removeShare: (shareId) => api.revokeShare(shareId),
    },
    invites: {
      invite: (orgId, email, role) => api.inviteMember({ email, role, organizationId: orgId }),
      pending: (orgId) => api.listInvitations(orgId),
      cancel: (invitationId) => api.cancelInvitation(invitationId),
      joinCode: async (orgId) => {
        await api.setActiveOrganization(orgId);
        return api.getJoinCode();
      },
    },
  };
}
