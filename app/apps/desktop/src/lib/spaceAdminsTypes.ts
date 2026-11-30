// The wire shape of Space settings › Admins (server `spaces/admins-api.ts`,
// `GET/POST/DELETE /api/orgs/:orgId/spaces/:groupId/admins`).

export interface SpaceAdminsView {
  groupId: string;
  groupName: string;
  /** The team's lead (directory or an admin's fix) and its stewards. */
  builtIn: { userId: string; name: string; email: string; why: ("lead" | "steward")[] }[];
  /** People a space admin added. */
  added: {
    userId: string;
    name: string;
    email: string;
    addedBy: { userId: string; name: string } | null;
    addedAt: string;
  }[];
  /** Workspace owners and admins, who can always run every space. */
  workspaceAdmins: { userId: string; name: string }[];
  /** Workspace members, only when asked for with `?directory=1`. */
  directory?: { userId: string; name: string; email: string }[];
  you: { userId: string; role: "admin" | "space_admin" };
  /** On a write: whether it changed anything. */
  changed?: boolean;
}
