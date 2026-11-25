import { afterEach, describe, expect, it } from "vitest";
import type { Invitation, Member, NoteVersion, Share } from "../../lib/api";
import { authManager } from "../../lib/auth/authManager";
import { useStore } from "../../store";
import type { WebPanelApi } from "../panelApi";
import { bindWebPanelStore, pendingOnly, setWebPanelNote, setWebPresence, splitOverlay, unbindWebPanelStore } from "../panelStore";

// How the browser build feeds the desktop panel components (W5b): the store
// they read, filled through the W5a adapters, and the store actions they call
// answered by those adapters.

const ORIGIN = "https://notes.example.com";
const share = (id: string, permission: Share["permission"]): Share =>
  ({ id, resourceType: "file", resourceId: `doc-${id}`, principalType: "org", principalId: "org-1", permission }) as unknown as Share;
const member = (userId: string, role: string): Member => ({
  id: `m-${userId}`,
  userId,
  organizationId: "org-1",
  role,
  user: { id: userId, email: `${userId}@example.com`, name: `Sample ${userId}` },
});
const invitation = (id: string, status: string) => ({ id, email: `${id}@example.com`, role: "member", status }) as unknown as Invitation;
const version = (id: number, content = `v${id}`) => ({ id, createdAt: "2026-11-25T00:00:00Z", content }) as unknown as NoteVersion;

function fakePanelApi(log: string[]): WebPanelApi {
  const versions = [version(2), version(1)];
  return {
    versions: {
      list: async (docId) => (log.push(`versions.list ${docId}`), versions),
      preview: async (docId, id) => (log.push(`versions.preview ${docId} ${id}`), { versionId: id, content: `text of ${id}` }),
      restore: async (docId, id) => (log.push(`versions.restore ${docId} ${id}`), { preRevertVersionId: 3, versions: [version(3), ...versions] }),
    },
    access: {
      teamAccess: async () => ({ mode: "open", grantId: "g", overrides: [] }),
      setTeamAccess: async () => ({}) as never,
      accessTree: async () => ({ folders: [], notes: [] }),
      shares: async () => [],
      whoCanAccess: async () => ({ members: [] }) as never,
      overlay: async (vaultId) => (log.push(`overlay ${vaultId}`), [share("a", "locked"), share("b", "denied"), share("c", "edit"), share("d", "view")]),
      members: async (orgId) => (log.push(`members ${orgId}`), [member("me", "owner"), member("writer", "member")]),
      setShare: async () => share("x", "locked"),
      removeShare: async () => {},
    },
    invites: {
      invite: async () => invitation("new", "pending"),
      pending: async (orgId) => (log.push(`pending ${orgId}`), [invitation("i1", "pending"), invitation("i2", "accepted")]),
      cancel: async () => {},
      joinCode: async (orgId) => (log.push(`joinCode ${orgId}`), "CODE1234"),
    },
  };
}

const session = (userId: string) => ({ user: { id: userId, email: `${userId}@example.com`, name: `Sample ${userId}` }, activeOrganizationId: null });
const vault = { id: "vault-1", organizationId: "org-1" };

afterEach(() => unbindWebPanelStore());

describe("splitOverlay / pendingOnly", () => {
  it("splits the overlay into locks, denies and lifts by permission, dropping any other kind", () => {
    const out = splitOverlay([share("a", "locked"), share("b", "denied"), share("c", "edit"), share("d", "view")]);
    expect(out.locks.map((s) => s.id)).toEqual(["a"]);
    expect(out.denies.map((s) => s.id)).toEqual(["b"]);
    expect(out.lifts.map((s) => s.id)).toEqual(["c"]);
  });

  it("keeps only pending invitations", () => {
    expect(pendingOnly([invitation("a", "pending"), invitation("b", "canceled")]).map((i) => i.id)).toEqual(["a"]);
  });
});

describe("bindWebPanelStore", () => {
  it("an owner: points the shared client at this origin and fills what the panels read", async () => {
    const log: string[] = [];
    const { role } = await bindWebPanelStore({ panelApi: fakePanelApi(log), origin: ORIGIN, session: session("me"), vault });
    expect(role).toBe("owner");
    expect(authManager.api.getBaseUrl()).toBe(ORIGIN);
    expect(authManager.api.getToken()).toBeNull();
    const s = useStore.getState();
    expect(s.session?.activeOrganizationId).toBe("org-1");
    expect(s.syncEnabled).toBe(true);
    expect(s.serverUrl).toBe(ORIGIN);
    expect(s.members.map((m) => m.userId)).toEqual(["me", "writer"]);
    expect(s.pendingInvitations.map((i) => i.id)).toEqual(["i1"]);
    expect(s.locks.map((l) => l.id)).toEqual(["a"]);
    expect(s.denies.map((l) => l.id)).toEqual(["b"]);
    expect(s.lifts.map((l) => l.id)).toEqual(["c"]);
    // The join code is asked for (which makes the vault active server-side) BEFORE People mounts.
    expect(log.indexOf("joinCode org-1")).toBeGreaterThan(-1);
    expect(log).toContain("pending org-1");
    expect(log).toContain("overlay vault-1");
  });

  it("a member: no join code or invitations are asked for (they would only 403)", async () => {
    const log: string[] = [];
    const { role } = await bindWebPanelStore({ panelApi: fakePanelApi(log), origin: ORIGIN, session: session("writer"), vault });
    expect(role).toBe("member");
    expect(log.some((l) => l.startsWith("joinCode") || l.startsWith("pending"))).toBe(false);
    expect(useStore.getState().pendingInvitations).toEqual([]);
  });

  it("the version-history actions the VersionPanel calls go through the adapters", async () => {
    const log: string[] = [];
    await bindWebPanelStore({ panelApi: fakePanelApi(log), origin: ORIGIN, session: session("me"), vault });
    await useStore.getState().openVersionPanel("doc-9");
    expect(useStore.getState().versionPanelDocId).toBe("doc-9");
    expect(useStore.getState().noteVersions?.map((v) => v.id)).toEqual([2, 1]);
    await useStore.getState().previewVersion(1);
    expect(useStore.getState().versionPreview).toEqual({ versionId: 1, content: "text of 1" });
    await useStore.getState().revertToVersion(1);
    expect(useStore.getState().versionPreview).toBeNull();
    expect(useStore.getState().noteVersions?.map((v) => v.id)).toEqual([3, 2, 1]);
    expect(log.filter((l) => l.startsWith("versions"))).toEqual([
      "versions.list doc-9",
      "versions.preview doc-9 1",
      "versions.restore doc-9 1",
    ]);
  });

  it("a preview answering after the panel moved to another note is dropped", async () => {
    const log: string[] = [];
    await bindWebPanelStore({ panelApi: fakePanelApi(log), origin: ORIGIN, session: session("me"), vault });
    await useStore.getState().openVersionPanel("doc-9");
    const pending = useStore.getState().previewVersion(2);
    useStore.setState({ versionPanelDocId: "doc-10" });
    await pending;
    expect(useStore.getState().versionPreview).toBeNull();
  });

  it("refreshLocks / refreshVault (called by AccessPanel and the Members section) re-read through the adapters", async () => {
    const log: string[] = [];
    await bindWebPanelStore({ panelApi: fakePanelApi(log), origin: ORIGIN, session: session("me"), vault });
    log.length = 0;
    await useStore.getState().refreshLocks();
    await useStore.getState().refreshVault();
    expect(log).toEqual(["overlay vault-1", "members org-1", "pending org-1"]);
  });
});

describe("open note, presence, sign-out", () => {
  it("publishes the open note as useOpenNoteDocId reads it, and the roster", () => {
    setWebPanelNote({ docId: "doc-1", path: "Whiteboard.md", title: "Whiteboard" });
    expect(useStore.getState().openNote).toEqual({ path: "Whiteboard.md", id: "doc-1", title: "Whiteboard" });
    expect(useStore.getState().docIdByPath).toEqual({ "Whiteboard.md": "doc-1" });
    setWebPresence([{ userId: "writer", docId: "doc-1", name: "Sample Writer", color: "#123456", status: "online", lastSeenAt: 1, stale: false }]);
    expect(useStore.getState().vaultPresence).toHaveLength(1);
  });

  it("unbind leaves nothing of the person in the store", async () => {
    await bindWebPanelStore({ panelApi: fakePanelApi([]), origin: ORIGIN, session: session("me"), vault });
    setWebPanelNote({ docId: "doc-1", path: "Whiteboard.md", title: "Whiteboard" });
    unbindWebPanelStore();
    const s = useStore.getState();
    expect(s.session).toBeNull();
    expect(s.members).toEqual([]);
    expect(s.pendingInvitations).toEqual([]);
    expect(s.locks).toEqual([]);
    expect(s.vaultPresence).toEqual([]);
    expect(s.openNote).toBeNull();
    expect(s.noteVersions).toBeNull();
  });
});
