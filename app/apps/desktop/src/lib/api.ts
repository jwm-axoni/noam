import type { SpaceAdminsView } from "./spaceAdminsTypes";
import type { AskHistoryTurn, AskReply, AskStatus, HelperPrefsResponse, HelperPrefsWire, NoteReadState } from "./askTypes";
import { askReplyOf, isEventStream, readAskStream, type AskStreamHooks } from "./askStream";
import type { ConnectionsOverview, MyConnections, PersonalTools } from "./connectionsTypes";
import type {
  FactorySummary,
  FilterOptions,
  FilterRule,
  SavedFilter,
  PageType,
  PageTypeProperty,
  NoteListPage,
  NoteListQuery,
  SidebarPrefs,
  SourceSummary,
  TeamHome,
  TeamRow,
  TeamSpaceRow,
  TypeCount,
  NoteListIcon,
} from "./sidebarTypes";
import { ACCESS_CHECK_MAX } from "@noam/contracts/access";
import type { NoteApprovalStatus } from "./approval/approvalCard";
import type { RelatedRecord } from "./editor/relatedRecords";
import type { Participant } from "./presence/participants";
import type { NeedsReviewFeed, ReviewAction, ToSortList } from "./reviewTypes";
import type { LifecycleAction, NoteVerification, RenameReviewView, VerificationRule } from "./verificationTypes";
import type { OrgHome, WhatsNewFilter, WhatsNewPage } from "./homeTypes";
import type { FeatureConfig, FeatureConfigPatch, GroupPlacement, OrgGroup, PlacementChangeBody, ResolvedFeatures } from "./featureTypes";
import type { GovernancePolicy, ManagedFolder, StoredGovernance } from "./governanceTypes";
import type { KbSettings, KbSettingsView } from "./knowledgeBaseTypes";
import type {
  AgentGrantInfo,
  EgressAllowlist,
  EgressAuditEntry,
  MintedScimToken,
  MintedServiceToken,
  ServiceIdentity,
  ServiceToken,
} from "./egressTypes";
import type { FactoryInfo, FactoryRequest, FactoryTrace } from "./factoryTypes";

// The ONE typed HTTP boundary to the Noam server. Every `fetch`
// to the server lives here — auth, organizations, registry, shares, sync-token.
// Components and managers call these methods; they never call `fetch` directly.
// (Tauri `invoke` lives in `ipc.ts`; these two are the only I/O boundaries.)
//
// Auth: Better Auth issues an opaque session token via the `set-auth-token`
// response header on sign-in/up (bearer plugin). We capture it, then send it as
// `Authorization: Bearer <token>` on every authenticated call. The token is
// persisted in the OS keychain by the auth manager — never here.

// ⚠️ Every call below is a WEBVIEW `fetch`, not Rust — we deliberately do not use
// tauri-plugin-http. So the `connect-src` in tauri.conf.json's CSP has to permit
// whatever server URL the user configures, or WebKit blocks the request before it
// leaves the app and reports only `TypeError: Load failed` (no CORS hint, nothing
// in the network tab). It bit us once: a CSP of `connect-src 'self' ipc: …` broke
// ALL remote traffic in packaged builds while dev kept working, which surfaced as
// a missing "Continue with Google" button (the capability probe below fails
// closed) plus "Load failed" on sign-in. Since self-hosting means the server URL
// is not knowable at build time, connect-src allows `https:`/`wss:` broadly;
// `script-src 'self'` stays the actual XSS boundary.
// The server a build points at before the user picks one in Settings. Dev talks
// to the local stack; a RELEASE build has NO default — there is no managed Noam
// service, every user self-hosts. A fresh install must therefore ask for the
// server address before sign-in (the auth dialog's choose-server step) rather
// than silently pointing anywhere. Self-hosters set it there; nothing is pinned
// at build time beyond the dev convenience below.
export const LOCAL_SERVER_URL = "http://localhost:3010";

/** Explicit opt-out of everything below: `VITE_SERVER_URL=… pnpm dev:desktop`. */
const ENV_SERVER_URL =
  (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim() || null;

export const DEFAULT_SERVER_URL =
  ENV_SERVER_URL ?? (import.meta.env.DEV ? LOCAL_SERVER_URL : "");

/**
 * The server to actually talk to, given whatever URL was persisted in the app
 * config (Settings → Connection writes it, and it survives across launches).
 *
 * A release build has no default, so an unconfigured install resolves to "" —
 * the app stays local-first and only starts auth/sync once the user picks a
 * server. Any persisted URL is honoured as-is.
 */
export function resolveServerUrl(persisted: string | null | undefined): string {
  const clean = stripTrailingSlash((persisted ?? "").trim());
  return clean || DEFAULT_SERVER_URL;
}

// ---- Types (mirror the server's JSON) -------------------------------------

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  emailVerified?: boolean;
  image?: string | null;
}

export interface SessionInfo {
  user: AuthUser;
  activeOrganizationId: string | null;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt?: string;
}

export interface Member {
  id: string;
  userId: string;
  organizationId: string;
  role: string;
  createdAt?: string;
  user?: { id: string; email: string; name: string };
}

export interface Invitation {
  id: string;
  email: string;
  role: string;
  status: string;
  organizationId: string;
  inviterId?: string;
  expiresAt?: string;
  /** Present on our own `/api/invitations/*` routes, absent on Better Auth's —
   *  which is why every consumer treats both as optional and falls back. */
  organizationName?: string;
  inviterName?: string;
}

/**
 * What an invitation id resolves to for someone who is not (yet) signed in as
 * the invitee — the public shoulder-tap an invite deep link lands on.
 *
 * Public because the id IS the capability: an unguessable UUID that only ever
 * reaches the invitee's inbox. It carries the vault name and who invited them
 * so the sign-in card can say what the person is joining instead of asking for
 * a password against an unexplained modal.
 */
export interface InvitationPreview {
  id: string;
  email: string;
  role: string;
  status: "pending" | "accepted" | "rejected" | "canceled" | "expired";
  organizationId: string;
  organizationName: string;
  inviterName: string | null;
  expiresAt?: string;
}

/**
 * Which sign-in routes the server actually offers. Every field is a capability,
 * so every field fails CLOSED — see {@link ApiClient.getAuthMethods}.
 */
export interface AuthMethods {
  emailPassword: boolean;
  google: boolean;
  /** Server can send a "choose a new password" email. */
  passwordReset: boolean;
  /** Server delivers invitations by email (otherwise the admin shares a link). */
  invitationEmail: boolean;
  /** Workforce single sign-on, present only when the server is configured for it. */
  oidc?: { id: string; name: string } | null;
}

/** One SCIM bearer an org's identity provider syncs accounts with (never the token itself). */
export interface ScimTokenInfo {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** One member with an unexpired session, from the owner/admin activity view. */
export interface SignedInMember {
  userId: string;
  sessions: number;
  lastSeenAt: string;
}

/** A group/department-principal share row, as `GET …/team-access` reports it. */
export interface GroupAccessOverride {
  id: string;
  groupId: string;
  vaultId: string | null;
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  permission: "edit" | "view";
}

export interface Vault {
  id: string;
  organizationId?: string;
  organization_id?: string;
  name: string;
  /** True when nothing new may be created at the vault root (see the General
   *  settings toggle). Absent on an older server — treat that as false. */
  rootFrozen?: boolean;
  root_frozen?: boolean;
}

export interface VaultSearchItem {
  docId: string;
  relPath: string;
  snippet: { text: string; matches: [number, number][] };
  approval?: string | null;
  freshness?: string | null;
}

export interface VaultSearchPage {
  items: VaultSearchItem[];
  nextCursor: string | null;
  total: number;
}

export interface RegisteredNote {
  id: string;
  docId?: string;
  doc_id?: string;
  vaultId?: string;
  vault_id?: string;
  folderId?: string | null;
  folder_id?: string | null;
  title: string | null;
  relPath?: string;
  rel_path?: string;
  /** Only with `listNotes(…, { flagHidden: true })`: a generated index page or a
   *  folder companion (`noam_kind`), which the web tree leaves out. */
  hidden?: boolean;
  /** Who last *edited* the note's content (never a rename/move), server-stamped
   *  from the authenticated editor — a teammate or an AI over MCP. Null until
   *  the note has been edited at least once since versioning shipped. */
  lastEditedBy?: string | null;
  last_edited_by?: string | null;
  lastEditedByName?: string | null;
  last_edited_by_name?: string | null;
  lastEditedAt?: string | null;
  last_edited_at?: string | null;
  /** The participant row (human OR agent) behind the last edit, server-stamped
   *  from the token/connection (ADR 0003) — for an agent's edit `lastEditedBy`
   *  is its minter, and only this names the agent. */
  lastEditedParticipant?: string | null;
  last_edited_participant?: string | null;
  lastEditedParticipantName?: string | null;
  last_edited_participant_name?: string | null;
  /** Palette id (see `lib/appearance`), shared by the whole team. */
  color?: string | null;
  /** Who created the note. Read by the inbound reconciler: a note the LOCAL user
   *  authored keeps a recoverable `.context/trash` copy when access to it is
   *  revoked, instead of being removed outright. */
  createdBy?: string | null;
  created_by?: string | null;
}

/** The normalized "last edited by" fact for one note (see {@link noteLastEdited}). */
export interface NoteLastEdited {
  userId: string | null;
  participantId: string | null;
  /** The participant's registry name when known, else the user's name. */
  name: string | null;
  /** ISO timestamp from the server. */
  at: string;
}

/** Flat structure listing that powers the Access panel (see `listAccessTree`). */
export interface AccessTreeResponse {
  folders: Array<{ id: string; path: string; color: string | null }>;
  notes: Array<{ id: string; relPath: string }>;
}

export interface RegisteredFolder {
  id: string;
  vaultId?: string;
  vault_id?: string;
  parentId?: string | null;
  parent_id?: string | null;
  name: string;
  path: string;
  /** Palette id (see `lib/appearance`), shared by the whole team. */
  color?: string | null;
}

export interface Share {
  id: string;
  // `vault` appears on exactly one row: the whole-vault Read-only posture that
  // `GET /vaults/:id/locks` reports as a synthetic lock. Item shares are only
  // ever folder/file.
  resourceType?: "folder" | "file" | "vault";
  resource_type?: "folder" | "file" | "vault";
  resourceId?: string;
  resource_id?: string;
  principalType?: "user" | "org";
  principal_type?: "user" | "org";
  principalId?: string;
  principal_id?: string;
  permission: "view" | "edit" | "locked" | "denied";
  createdBy?: string;
  created_by?: string;
}

export type Permission = "view" | "edit";

/** The vault-wide access mode (see {@link ContextApi.getTeamAccess}). */
export type TeamAccessMode = "open" | "readonly" | "private";

/** One org-principal share row sitting on a folder or note *inside* the vault. */
export interface TeamAccessOverride {
  id: string;
  vaultId: string;
  resourceType: "folder" | "file";
  resourceId: string;
  permission: "edit" | "view" | "locked" | "denied";
}

/**
 * The vault's team access as one answer: the mode, the grant row backing it,
 * and every per-item org row a whole-vault change would replace.
 *
 * One request rather than "list the vault's shares, then work the rest out"
 * because the Access panel has to say how many settings it is about to clear
 * *before* the user confirms, and a count assembled from several round trips
 * is a count that can be wrong.
 */
export interface TeamAccess {
  mode: TeamAccessMode;
  grantId: string | null;
  overrides: TeamAccessOverride[];
  /** Group and department rows a whole-vault change would also clear (only with `clearGroupGrants`). */
  groupOverrides?: GroupAccessOverride[];
}

/** What a whole-vault mode change actually did. */
export interface TeamAccessResult {
  mode: TeamAccessMode;
  /** Per-item org rows deleted. */
  cleared: number;
  /** Live sync sockets force-closed because the new mode revoked their access. */
  disconnectedDocs: number;
  /** False when the mode was already this and only the per-item rows went. */
  postureChanged: boolean;
}

/** One member's effective access to a resource, as resolved server-side. */
export interface ResolvedMemberAccess {
  userId: string;
  name: string | null;
  email: string | null;
  role: string;
  permission: "edit" | "view" | "none";
  /** True when a lock reduced an otherwise-`edit` member down to `view`. */
  capped: boolean;
  /** True when the `none` is an explicit per-member block, not a missing grant. */
  denied?: boolean;
}

export interface AccessResolution {
  members: ResolvedMemberAccess[];
}

/** One view/edit grant that reaches a note (its own, an ancestor folder's, or the vault's). */
export interface SharingGrant {
  id: string;
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  /** True when the row sits on a folder above the note (or the vault), not on the note. */
  inherited: boolean;
  folderName: string | null;
  principalType: "user" | "org" | "group";
  principalId: string;
  principalName: string | null;
  groupKind: "group" | "department" | null;
  /** How many vault members are in the group (1 for a person, 0 for the whole vault). */
  memberCount: number;
  /** Who is in the group: only for an owner/admin, or a steward of that department. */
  memberIds: string[];
  stewardIds: string[];
  permission: "view" | "edit";
  /** What the row actually gives here: `none` when the note is Private to the team, `view` under a lock. */
  effective: "view" | "edit" | "none";
  /** How many people who can open the note this row reaches (0 = it lets nobody in). */
  reach: number;
  createdBy: string | null;
  createdByName: string | null;
  /** Whether THIS caller may re-grant the row at another level (the server's write rules). */
  canChange: boolean;
  /** Whether THIS caller may remove the row. */
  canRemove: boolean;
}

/** The web Share popover's read: `GET /api/resolve-access` with its sharing detail. */
export interface NoteSharing extends AccessResolution {
  grants: SharingGrant[];
  /** The note is Private to the team: every team and group grant on it lets nobody in. */
  itemPrivate: boolean;
  /** The groups that let someone in, and how many readers no such group accounts for. */
  summary: { groups: { id: string; name: string | null }[]; others: number };
  /** Departments granted here that the note's owner stewards, when the caller may know. */
  ownerStewardOf: string[];
  managed: {
    folderId: string;
    name: string;
    ownerGroupId: string | null;
    ownerGroupName: string | null;
    ownerGroupKind: "group" | "department" | null;
    ownerMemberCount: number;
    ownerMemberIds: string[];
  } | null;
  groups: { id: string; name: string; kind: "group" | "department"; memberCount: number }[];
  createdBy: string | null;
  viewer: { userId: string; stewardCap: "view" | "edit" | null; isAdmin: boolean };
}

/** An MCP access token (metadata only; the plaintext is shown once at creation). */
/** A note's public browser link (server-rendered read-only page). */
export interface PublicLink {
  id: string;
  docId: string;
  /** The full shareable url — built by the server, so it names the right origin. */
  url: string;
  createdAt: string;
}

/** One scope row on an agent token (ADR 0003 item 2). `vault` ids are the org id. */
export interface McpTokenScope {
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  permission: "view" | "edit";
}

/** A scope template the server offers at mint (`GET /api/mcp/tokens` `presets`). */
export type McpScopePreset = "reader" | "drafter" | "editor";

export interface McpTokenRow {
  id: string;
  name: string;
  /** `user` acts as its holder (sunset); `agent` acts as one agent participant. */
  kind: "user" | "agent";
  tokenPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Tool calls made with this connection so far. */
  useCount: number;
  /** The client on the other end (its User-Agent), if it has ever connected. */
  lastClient: string | null;
  userId: string;
  participantId: string | null;
  participantName: string | null;
  expiresAt: string | null;
  /** Unused for 30+ days. */
  stale: boolean;
  /** Empty for a user token (it acts with its holder's full access). */
  scopes: McpTokenScope[];
}

/** Body for minting an agent token, or for migrating a user token to one. */
export interface AgentTokenRequest {
  participantId: string;
  preset: McpScopePreset;
  /** Required for `drafter`: the one folder it may write in. */
  folderId?: string;
  name?: string;
}

/** One MCP tool a connection can reach, classified for a compact access badge. */
export interface McpToolInfo {
  name: string;
  description: string;
  access: "read" | "write" | "destructive";
}

/** The MCP connections view for a vault: each token plus the shared tool catalog. */
export interface McpConnections {
  tokens: McpTokenRow[];
  tools: McpToolInfo[];
  presets: Array<{ name: McpScopePreset; description: string }>;
  /** ISO date after which `user` tokens stop working; null from an older server. */
  userTokenSunset: string | null;
}

/** Attachment blob metadata returned by the server (camelCase). */
export interface BlobMeta {
  id: string;
  sha256: string;
  size: number;
  mime: string | null;
  relPath: string | null;
  filename?: string | null;
  /** True when the upload deduped to an existing row (server-set). */
  deduped?: boolean;
}

// ---- Versioning (per-note history + vault checkpoints) --------------------

/**
 * One stored state of a note. Content is deliberately absent — the list is
 * fetched constantly (every panel open) and a version is the full markdown, so
 * the body only travels when someone actually previews or reverts
 * ({@link NoteVersionDetail}).
 *
 * `id` is a JS number (the server narrows its BIGSERIAL), `size` is bytes.
 */
export interface NoteVersion {
  id: number;
  createdAt: string;
  /** `idle` = captured at the end of an edit session; `pre-revert` = the state
   *  that was replaced, captured so a revert is itself undoable. */
  cause: "idle" | "pre-revert";
  authorId: string | null;
  /** Display name: the author PARTICIPANT's registry name when the server
   *  stamped one (so an agent's version names the agent), else the user's. */
  authorName: string | null;
  authorParticipant?: string | null;
  authorParticipantName?: string | null;
  sha256: string;
  size: number;
}

/** Prefer the participant's name as the version's author label (ADR 0003). */
function withParticipantAuthor<T extends NoteVersion>(v: T): T {
  return v.authorParticipantName ? { ...v, authorName: v.authorParticipantName } : v;
}

export interface NoteVersionDetail extends NoteVersion {
  content: string;
}

/** A vault-wide snapshot (structure + content of every note at one moment). */
export interface VaultCheckpoint {
  id: string;
  kind: "auto" | "manual";
  label: string | null;
  createdAt: string;
  createdBy: string | null;
  createdByName: string | null;
  noteCount: number;
}

/** What a whole-vault revert did. Attachments/blobs are never touched. */
export interface VaultRevertResult {
  ok: true;
  docsChanged: number;
  docsRestored: number;
  docsDeleted: number;
  foldersCreated: number;
  /** Notes kept as-is because the snapshot was empty while the live note had
   *  text — the revert's data-loss firewall refusing to bulldoze content. */
  docsKeptOverEmpty?: number;
  /** The auto checkpoint taken just before the revert — this is the undo. */
  preRevertCheckpointId: string;
}

export interface SyncTokenResponse {
  token: string;
  docId: string;
  vaultId: string;
  readOnly: boolean;
  permission: Permission;
}

/** Vault-scoped token for the background replication channel (spec 05 §7). */
export interface VaultSyncTokenResponse {
  token: string;
  vaultId: string;
}

// ---- Billing (subscription) ----------------------------------------------

/** One purchasable plan variant (e.g. Pro monthly / yearly). Amount is in the
 *  currency's minor units (cents). */
export interface BillingPlan {
  id: string;
  label: string;
  amount: number;
  currency: string;
  interval: "month" | "year";
}

/** Server-wide billing capability (public; no auth). `enabled: false` means the
 *  server has no billing configured — a self-host runs with unlimited limits. */
export interface BillingConfig {
  enabled: boolean;
  plans?: BillingPlan[];
  freeLimits?: { vaultsPerUser: number; membersPerVault: number };
}

/** A single vault's subscription state + seat usage. */
export interface OrgBilling {
  plan: "free" | "pro";
  status: "none" | "active" | "past_due" | "canceled";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Cadence + price of the live subscription, straight from the provider's
   *  snapshot — so a row can be priced without matching it back to a
   *  `BillingPlan`. All three are null on a vault with no subscription
   *  (#109). `amount` is minor units, like {@link BillingPlan.amount}. */
  interval: "month" | "year" | null;
  amount: number | null;
  currency: string | null;
  /** `limit: null` = unlimited (paid). */
  seats: { members: number; pendingInvitations: number; limit: number | null };
}

/** One row of the Subscriptions list: a vault the caller belongs to. */
export interface MyBillingVault {
  orgId: string;
  name: string;
  role: "owner" | "admin" | "member";
  plan: "free" | "pro";
  status: "none" | "active" | "past_due" | "canceled";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  interval: "month" | "year" | null;
  amount: number | null;
  currency: string | null;
  seats: { members: number; pendingInvitations: number; limit: number | null };
  /** The vault's owner — who to point a member at when they can't act. */
  billingOwner: { userId: string; name: string; email: string } | null;
  /** Owner or admin: may upgrade this vault or open its portal. */
  canManage: boolean;
  /** Owner AND the subscription is live: may move it to another vault. */
  canTransfer: boolean;
}

/**
 * A subscription whose vault is gone. Deleting a vault cancels its
 * subscription at the period end rather than instantly, so the paid time the
 * user already bought survives the vault — and has to be reachable from
 * somewhere (#109/#111). The server keeps the row as a tombstone; this is it.
 */
export interface OrphanedSubscription {
  orgId: string;
  orgName: string | null;
  deletedAt: string;
  status: "active" | "past_due";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  interval: "month" | "year" | null;
  amount: number | null;
  currency: string | null;
}

/**
 * Every subscription the caller can see or act on, in one shot. The per-vault
 * `GET /api/billing/orgs/:orgId` can't answer this: role is only known for the
 * active org and plan is only known one org at a time.
 */
export interface MyBilling {
  vaults: MyBillingVault[];
  orphaned: OrphanedSubscription[];
  freeLimits: {
    vaultsPerUser: number;
    membersPerVault: number;
    /** Owned vaults with no subscription — what counts against the cap. */
    freeVaultsUsed: number;
  };
}

/** What `DELETE /api/orgs/:orgId` reports back. */
export interface VaultDeleteResult {
  deleted: boolean;
  vaults: number;
  docs: number;
  /** Set when the deleted vault carried a live subscription: the server told
   *  the provider to stop at the period end, and this is when that is. */
  subscription: { cancelAtPeriodEnd: boolean; currentPeriodEnd: string | null } | null;
}

export type { NoteApprovalStatus } from "./approval/approvalCard";

/** What `POST /api/notes/:id/approvals` returns for a recorded approval. */
export interface NoteApprovalReceipt {
  id: number;
  docId: string;
  revision: string;
  approvedAt: string;
  approvedBy: string;
}

/** A person a knowledge base answer names (`GET /api/notes/:docId/kb`). */
export interface KbPerson {
  id: string;
  name: string | null;
}

/** One run of the published text against the draft, credited to who changed it. */
export type KbChangeOp =
  | { t: "="; text: string }
  | { t: "+" | "-"; text: string; by: KbPerson | null; at: string | null };

export type KbStatus = "draft" | "in_review" | "verified";

/** `GET /api/notes/:docId/kb`: a page as this caller reads it. */
export interface NoteKnowledgeBase {
  knowledgeBase: { folderId: string; groupId: string | null } | null;
  vaultId: string;
  /** Where the page sits (for a reader, whose sidebar tree is the only other place that names it). */
  relPath: string;
  /** live = the draft (people who write drafts here, and the page's reviewers); published = the published text only. */
  access: "live" | "published";
  status: KbStatus;
  author: KbPerson | null;
  liveRevision?: string | null;
  published: { revision: string; publishedAt: string; publishedBy: KbPerson | null; content: string } | null;
  inReview: { requestedBy: KbPerson | null; requestedAt: string; revision: string | null } | null;
  changes: { count: number; contributors: KbPerson[]; ops: KbChangeOp[] } | null;
  /** May edit the page itself (live access `edit`). */
  canEdit?: boolean;
  canSubmit: boolean;
  canPublish: boolean;
  canSendBack: boolean;
}

/** `GET /api/orgs/:orgId/knowledge-bases`. */
export interface KnowledgeBaseRow {
  folderId: string;
  vaultId: string;
  groupId: string | null;
  path: string;
  writes: boolean;
  /** May open its Space settings (owners/admins and the team's leads). */
  canManage?: boolean;
}

/** `GET /api/vaults/:vaultId/knowledge-base/:folderId/tree`. */
export interface KnowledgeBaseTree {
  knowledgeBase: KnowledgeBaseRow;
  folders: { id: string; parentId: string | null; name: string; path: string; sort?: number | null }[];
  pages: {
    docId: string;
    relPath: string;
    folderId: string | null;
    access: "live" | "published";
    status: KbStatus;
    publishedAt: string | null;
    /** The face of the text this reader may see (older servers leave these out). */
    updatedAt?: string | null;
    ownerName?: string | null;
    type?: string | null;
    icon?: NoteListIcon | null;
    tags?: string[];
    excerpt?: string | null;
  }[];
}

/** One note linking to another: `GET /api/vaults/:id/notes/:docId/backlinks`. */
/** One page's icon and type, as `GET …/page-faces` answers it. */
export interface PageFaceRow {
  docId: string;
  icon: NoteListIcon | null;
  type: string | null;
}

/** Page analytics (server `src/analytics/`, `GET /api/notes/:id/activity`). */
export interface PageActivity {
  days: 7 | 30 | 90;
  views: number;
  people: number;
  daily: { day: string; views: number }[];
  helpful: { yes: number; no: number };
  myVote: boolean | null;
  agentReads: number;
  recent: { kind: "edited" | "commented"; name: string | null; at: string }[];
  /** Only for the page's owner and workspace admins; null otherwise. */
  viewers: { total: number; people: { userId: string; name: string | null; lastViewedAt: string }[] } | null;
  /** Only for the page's owner and workspace admins; null otherwise. */
  feedback: { name: string | null; note: string; at: string }[] | null;
}

export interface UsagePageRow {
  docId: string;
  vaultId: string;
  relPath: string;
  people: number;
  views: number;
  helpful: { yes: number; no: number };
}

/** The workspace Usage report (`GET /api/orgs/:orgId/usage`, owners/admins). Counts only. */
export interface UsageReport {
  days: 7 | 30 | 90;
  members: number;
  activePeople: number;
  pageViews: number;
  previousPageViews: number;
  pagesEdited: number;
  editors: number;
  agentReads: number;
  agents: number;
  daily: { day: string; people: number }[];
  spaces: { name: string; people: number; views: number; helpful: { yes: number; no: number } }[];
  topPages: UsagePageRow[];
  needsAttention: (UsagePageRow & { reason: "not_helpful" | "unread"; notHelpful: number; lastViewedAt: string | null })[];
}

// ---- Settings › System (server `http/routes/system.ts`, picked option B) ----

export interface SystemAccess {
  role: "owner" | "admin";
  /** True when this admin may see the SERVER's health, not only the workspace's audit log. */
  serverWide: boolean;
  reason: string | null;
}

export type SystemTone = "ok" | "warn" | "bad" | "off";

export interface SystemOverview {
  status: "healthy" | "attention" | "trouble";
  attention: { id: string; tone: "warn" | "bad"; text: string }[];
  version: string;
  node: string;
  startedAt: string;
  uptimeSeconds: number;
  cpu: { pct: number; cores: number; peak: { pct: number; at: string } | null };
  memory: { usedBytes: number; limitBytes: number; heapUsedBytes: number; heapLimitBytes: number };
  storage: {
    usedBytes: number;
    limitBytes: number | null;
    filesBytes: number;
    historyBytes: number;
    otherBytes: number;
    growthBytes: number;
    spanDays: number;
    fullInDays: number | null;
    alertPct: number;
  };
  background: { id: string; label: string; tone: SystemTone; text: string }[];
  history: { day: string; cpuAvg: number; cpuMax: number; dbBytes: number; filesBytes: number; historyBytes: number }[];
  problems: { crashes: number; errorsToday: number; warningsToday: number };
  sampling: { minutes: number; samples: number };
}

export type SystemProblemLevel = "warning" | "error" | "crash";

export interface SystemProblem {
  id: string;
  level: SystemProblemLevel;
  area: string;
  where: string;
  title: string;
  message: string;
  count: number;
  today: number;
  total: number;
  firstSeen: string;
  lastSeen: string;
  hint: { title: string; means: string; fix: string } | null;
}

export interface SystemAuditRow {
  id: string;
  at: string;
  actor: { kind: "user" | "agent" | "service" | "directory" | "system"; id: string | null; name: string };
  area: string;
  areaLabel: string;
  action: string;
  summary: string;
  target: { type: string; id: string } | null;
  details: Record<string, unknown>;
}

export interface SystemAuditPage {
  items: SystemAuditRow[];
  nextCursor: string | null;
  actors: { id: string; name: string }[];
  areas: { id: string; label: string }[];
  retentionDays: number;
}

export interface SystemAuditFilter {
  days: number;
  area?: string | null;
  actor?: string | null;
}

export interface SystemMetricsToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
}

export interface SystemMonitoring {
  metricsUrl: string;
  envTokenSet: boolean;
  tokens: SystemMetricsToken[];
  logFormat: string;
  logLevel: string;
  storageLimitGb: number | null;
  sampleMinutes: number;
}

export interface SystemAlerts {
  enabled: boolean;
  storagePct: number;
  canSend: boolean;
  storageLimitSet: boolean;
  recipients: number;
}

// ---- Settings › System › Search index (server `http/routes/embeddings.ts` + the passage index) ----

export type EmbeddingAdapter = "none" | "local" | "openai";

/** `GET/PUT /api/orgs/:orgId/embeddings/settings`. Never the key itself: `hasApiKey`. */
export interface EmbeddingSettings {
  enabled: boolean;
  adapter: EmbeddingAdapter;
  model: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyUnreadable: boolean;
  dim: number | null;
  fingerprint: string | null;
  isExternal: boolean;
  vectorsPurgeAfter: string | null;
  pgvectorAvailable: boolean;
  reembedRequired: boolean;
  lastError: string | null;
  updatedAt: string | null;
  localModels: { model: string; dim: number; label: string }[];
  localModelSupported: boolean;
  /** Absent on a server older than the setup screen. */
  purgeGraceHours?: number;
}

/** What a PUT may say: an absent field is kept, `apiKey: null` removes the key. */
export interface EmbeddingSettingsPatch {
  enabled?: boolean;
  adapter?: EmbeddingAdapter;
  model?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  /** `null` asks the server to learn the endpoint's vector size again. */
  dim?: number | null;
}

export type SemanticReason = "disabled" | "no_embedder" | "dimension_unknown" | "pgvector_unavailable" | "reembed_in_progress";

/** `GET /api/orgs/:orgId/embeddings/status` (server admins only). Counts and codes, never text. */
export interface EmbeddingStatus {
  enabled: boolean;
  provider: { adapter: string; model: string | null; dim: number | null; fingerprint: string | null; isExternal: boolean };
  pgvectorAvailable: boolean;
  semanticReady: boolean;
  semanticReason: SemanticReason | null;
  reembedRequired: boolean;
  vectorsPurgeAfter: string | null;
  chunks: { total: number; embedded: number; pending: number; egressBlocked: number; failed: number; retrying: number };
  progress: number;
  worker: {
    leaseHeld: boolean;
    leaseExpiresAt: string | null;
    lastRunAt: string | null;
    nextRunAt: string | null;
    embeddedTotal: number;
    lastError: string | null;
  };
  lastError: string | null;
  lastErrorAt: string | null;
}

export type PassageBackfillStatus = "pending" | "running" | "done" | "failed";

export interface PassageIndexVault {
  vaultId: string;
  notes: number;
  liveChunked: number;
  approvedNotes: number;
  approvedChunked: number;
  chunks: number;
  embeddedChunks: number;
  backfill: {
    status: PassageBackfillStatus;
    total: number;
    processed: number;
    chunked: number;
    failed: number;
    lastError: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    updatedAt: string;
  } | null;
}

/** `GET /api/orgs/:orgId/system/passage-index` (server admins only). */
export interface PassageIndexStatus {
  chunkerVersion: number;
  notes: number;
  liveChunked: number;
  pending: number;
  approvedNotes: number;
  approvedChunked: number;
  chunks: number;
  embeddedChunks: number;
  status: "current" | "pending" | "running" | "failed";
  vaults: PassageIndexVault[];
}

export interface NoteBacklink {
  id: string;
  path: string;
  title: string;
  linkText: string;
}

/** A comment thread's anchor (`GET /api/notes/:docId/comments`). */
export interface CommentAnchor {
  /** The highlighted text; null = a comment on the whole page. */
  quote: string | null;
  prefix: string;
  suffix: string;
  /** The web's Yjs relative positions (opaque to the server); null from MCP. */
  rel: string | null;
}

export interface CommentAuthor {
  kind: "human" | "agent";
  userId: string | null;
  participantId: string | null;
  name: string;
  color: string;
}

export interface CommentView {
  id: string;
  author: CommentAuthor;
  via: "web" | "mcp";
  body: string;
  mentions: { userId: string; name: string }[];
  createdAt: string;
  editedAt: string | null;
  canEdit: boolean;
  canDelete: boolean;
}

export interface CommentThread {
  id: string;
  docId: string;
  anchor: CommentAnchor;
  createdAt: string;
  createdBy: string | null;
  createdParticipant: string | null;
  resolved: { at: string; by: { name: string; kind: "human" | "agent" } | null } | null;
  canResolve: boolean;
  comments: CommentView[];
}

/** Every write answers with the note's whole thread list, like the GET. */
export interface NoteComments {
  docId: string;
  truncated: boolean;
  canComment: boolean;
  threads: CommentThread[];
}

/** A rejected server response — carries the HTTP status for callers to branch on. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * A server address didn't check out. Thrown by {@link ApiClient.health}, which
 * is the one probe in this file that must NOT fail closed.
 *
 * The two kinds are worth telling apart because they send the user to different
 * places: `unreachable` means look at the URL, the DNS and whether the box is
 * up; `not-noam` means the address is fine and something else is answering on
 * it (a proxy's default page, a different app, the wrong port).
 */
export class ServerCheckError extends Error {
  constructor(
    public kind: "unreachable" | "not-noam",
    message: string,
  ) {
    super(message);
    this.name = "ServerCheckError";
  }
}

/** How long a server gets to answer `/health` before we call it unreachable. */
export const HEALTH_TIMEOUT_MS = 6000;

/**
 * Most doc ids one {@link ContextApi.accessCheck} call may carry.
 *
 * Shared with the server through `@noam/contracts`. The server answers 400
 * above it, while the client treats a 400 as "no answer". One oversized request
 * would otherwise turn every revocation on a vault this large into a permanent,
 * repeating failure.
 */
export { ACCESS_CHECK_MAX };

/**
 * Abort an access-check that has not answered in this long.
 *
 * The server resolves each id through `effectivePermission`, so its work grows
 * with the list. Generous enough for a full 2000-id slice on a remote database,
 * short enough that a wedged proxy does not hold up the pull that decides
 * whether files leave the disk. A timeout reads as "no answer", which removes
 * nothing.
 */
export const ACCESS_CHECK_TIMEOUT_MS = 30_000;

// The two things a person can actually act on. Kept as constants so the dialog
// and Settings → Connection say the same words for the same failure.
const UNREACHABLE_MESSAGE =
  "Couldn't reach that server. Check the URL and that it's online.";
const NOT_NOAM_MESSAGE = "That address answered, but it isn't a Noam server.";

type FetchLike = typeof fetch;

export interface ApiClientOptions {
  baseUrl?: string;
  token?: string | null;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Override the generated client instance id (tests). See `getClientId`. */
  clientId?: string;
  /**
   * The browser build (served by the server on its own origin) authenticates
   * with Better Auth's HttpOnly session cookie, which `fetch` sends on its own
   * for same-origin calls. There is no token to hold, so {@link getSession}
   * must ask the server even with none. The desktop leaves this off.
   */
  cookieSession?: boolean;
}

/** Header carrying `ApiClient.getClientId()`; mirrors the server's ORIGIN_HEADER. */
export const ORIGIN_HEADER = "x-noam-origin";

/** A random opaque id for one app instance. */
function newClientId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `c-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  }
}

/**
 * Stateful client: holds the base URL + bearer token in memory. The auth
 * manager owns persistence (keychain) and calls `setToken`.
 */
export class ApiClient {
  private baseUrl: string;
  private token: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly clientId: string;
  private readonly cookieSession: boolean;

  constructor(opts: ApiClientOptions = {}) {
    this.baseUrl = stripTrailingSlash(opts.baseUrl ?? DEFAULT_SERVER_URL);
    this.token = opts.token ?? null;
    // Bind so a destructured fetch keeps its `this` (window/globalThis).
    const f = opts.fetchImpl ?? fetch;
    this.fetchImpl = f === fetch ? f.bind(globalThis) : f;
    this.clientId = opts.clientId ?? newClientId();
    this.cookieSession = opts.cookieSession ?? false;
  }

  /**
   * This app instance's opaque id. Sent on every HTTP call as `x-noam-origin`
   * and in the vault channel's `hello`, so the server can tell "this structural
   * change came from the client I'm about to notify" and skip the round trip —
   * a reconcile no longer makes the server tell its author to re-pull its own
   * writes (one full ACL recompute per notification). Stable for the process,
   * meaningless across restarts, and never used for authorization.
   */
  getClientId(): string {
    return this.clientId;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }
  setBaseUrl(url: string): void {
    this.baseUrl = stripTrailingSlash(url);
  }
  getToken(): string | null {
    return this.token;
  }
  setToken(token: string | null): void {
    this.token = token;
  }

  // ---- low-level request --------------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      captureAuthToken?: boolean;
      query?: Record<string, string | undefined>;
      /**
       * Abort the request after this many ms.
       *
       * Off by default — most calls are small and the caller has nothing better
       * to do than wait. Set it where the SERVER's work is proportional to what
       * we asked for, so a slow answer is a real possibility rather than a
       * pathology: a host that accepts the connection and then takes minutes
       * leaves the caller hanging, and for the access-check that means a pull
       * that never finishes deciding whether to delete files.
       */
      timeoutMs?: number;
      /** Let the request outlive the page (a "left this note" beacon sent while the tab closes). */
      keepalive?: boolean;
    } = {},
  ): Promise<{ data: T; authToken: string | null }> {
    const url = new URL(this.baseUrl + path);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, v);
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      [ORIGIN_HEADER]: this.clientId,
    };
    // Better Auth requires an Origin (CSRF). In the Tauri webview the browser
    // sets the real webview origin (the server trusts it via trustedOrigins);
    // in Node (tests) fetch sends none, so we supply the server's own origin,
    // which Better Auth trusts by default. Browsers ignore this forbidden header.
    try {
      headers.Origin = new URL(this.baseUrl).origin;
    } catch {
      /* leave unset */
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let bodyInit: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyInit = JSON.stringify(opts.body);
    }

    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (opts.timeoutMs !== undefined) {
      controller = new AbortController();
      timer = setTimeout(() => controller?.abort(), opts.timeoutMs);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: bodyInit,
        ...(controller ? { signal: controller.signal } : {}),
        ...(opts.keepalive ? { keepalive: true } : {}),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    // Better Auth returns the opaque session token in this header on sign-in/up.
    const authToken = opts.captureAuthToken ? res.headers.get("set-auth-token") : null;

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const msg =
        (parsed && typeof parsed === "object" && "message" in parsed
          ? String((parsed as { message?: unknown }).message)
          : undefined) ??
        (parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error)
          : undefined) ??
        `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, parsed);
    }

    return { data: parsed as T, authToken };
  }

  // ---- Reachability -------------------------------------------------------

  /**
   * Is there a Noam server at this address? Resolves if yes, throws a
   * {@link ServerCheckError} if no.
   *
   * The ONE probe in this file that fails OPEN, and it exists precisely because
   * the other two don't. `getAuthMethods` and `getBillingConfig` are capability
   * probes: they swallow every failure and answer "not configured", which is
   * right for deciding whether to draw a button and useless for telling someone
   * their server URL is wrong. Building the onboarding check on either of them
   * would report "connected" for a typo'd hostname.
   *
   * Takes an explicit `baseUrl` because it runs BEFORE the URL is adopted —
   * validating a candidate must not disturb the client's current base or its
   * token. It also sends no `Authorization`: `/health` is public, and the point
   * is to test the address, not the session.
   *
   * `AbortController` rather than a bare `fetch`: a host that accepts the TCP
   * connection and then says nothing (a firewall, a hung proxy) would otherwise
   * leave the Connect button spinning indefinitely.
   */
  async health(baseUrl?: string): Promise<void> {
    const base = stripTrailingSlash((baseUrl ?? this.baseUrl).trim());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(`${base}/health`, {
        method: "GET",
        headers: { Accept: "application/json", [ORIGIN_HEADER]: this.clientId },
        signal: controller.signal,
      });
    } catch {
      // A timeout, DNS failure, refused connection and a CSP block all land
      // here, and the webview reports the last one as a bare `TypeError: Load
      // failed` — so the message stays about the address rather than guessing.
      throw new ServerCheckError("unreachable", UNREACHABLE_MESSAGE);
    } finally {
      clearTimeout(timer);
    }
    // A 5xx is the server's own, or a proxy in front of it saying the app is
    // down — "check it's online" is the useful thing to say, not "wrong app".
    if (res.status >= 500) throw new ServerCheckError("unreachable", UNREACHABLE_MESSAGE);
    if (!res.ok) throw new ServerCheckError("not-noam", NOT_NOAM_MESSAGE);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 200 with HTML: something is there, it just isn't us.
      throw new ServerCheckError("not-noam", NOT_NOAM_MESSAGE);
    }
    const ok =
      !!parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === true;
    if (!ok) throw new ServerCheckError("not-noam", NOT_NOAM_MESSAGE);
  }

  // ---- Auth (Better Auth) -------------------------------------------------

  /** Sign up with email+password. Returns the session token to persist. */
  async signUp(input: { email: string; password: string; name: string }): Promise<{
    user: AuthUser;
    token: string | null;
  }> {
    const { data, authToken } = await this.request<{ user: AuthUser; token?: string }>(
      "POST",
      "/api/auth/sign-up/email",
      { body: input, captureAuthToken: true },
    );
    const token = authToken ?? data.token ?? null;
    if (token) this.token = token;
    return { user: data.user, token };
  }

  /** Sign in with email+password. Returns the session token to persist. */
  async signIn(input: { email: string; password: string }): Promise<{
    user: AuthUser;
    token: string | null;
  }> {
    const { data, authToken } = await this.request<{ user: AuthUser; token?: string }>(
      "POST",
      "/api/auth/sign-in/email",
      { body: input, captureAuthToken: true },
    );
    const token = authToken ?? data.token ?? null;
    if (token) this.token = token;
    return { user: data.user, token };
  }

  async signOut(): Promise<void> {
    try {
      await this.request<unknown>("POST", "/api/auth/sign-out", { body: {} });
    } finally {
      this.token = null;
    }
  }

  /**
   * Update the signed-in user's profile. Better Auth stores `name` and `image`
   * (avatar URL) on the user, so these follow the account across devices and
   * every vault. Callers re-fetch the session afterward to pick up the
   * updated user object.
   */
  async updateUser(input: { name?: string; image?: string | null }): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/update-user", { body: input });
  }

  /** Change the signed-in person's password (Better Auth); other sessions stay signed in. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/change-password", {
      body: { currentPassword, newPassword, revokeOtherSessions: false },
    });
  }

  /**
   * The caller's own private "My notes" folder in a vault, made on first call
   * (idempotent server-side). Only its owner can open what is inside.
   */
  async ensurePersonalSpace(vaultId: string): Promise<{ folderId: string; path: string; created: boolean }> {
    const { data } = await this.request<{ folderId: string; path: string; created: boolean }>(
      "POST",
      `/api/vaults/${encodeURIComponent(vaultId)}/personal-space`,
    );
    return data;
  }

  // ---- Google sign-in (social, via desktop loopback) ----------------------

  /**
   * Which sign-in methods the server offers (Google, password reset and invite
   * email are all config-gated).
   *
   * Every field beyond `emailPassword` is read with `!!`, so an OLDER server
   * that answers only `{ emailPassword, google }` reports the new capabilities
   * as absent — which is the right answer for it, and the reason the UI hides
   * "Forgot password?" rather than offering a route that silently does nothing.
   */
  async getAuthMethods(): Promise<AuthMethods> {
    try {
      const { data } = await this.request<Partial<AuthMethods>>("GET", "/api/auth-methods");
      return {
        emailPassword: data.emailPassword !== false,
        google: !!data.google,
        passwordReset: !!data.passwordReset,
        invitationEmail: !!data.invitationEmail,
        oidc:
          data.oidc && typeof data.oidc === "object" && typeof data.oidc.name === "string"
            ? { id: String(data.oidc.id ?? "oidc"), name: data.oidc.name }
            : null,
      };
    } catch {
      // Fails CLOSED, and deliberately so: an older/self-hosted server without
      // this endpoint should hide the Google button rather than offer a route
      // that cannot work. Note the cost of that choice — a plain network failure
      // (server down, wrong URL, CSP blocking us) is indistinguishable here from
      // "Google not configured", so a hidden Google button is not proof the
      // server lacks it. Check /api/auth-methods with curl before believing it.
      return {
        emailPassword: true,
        google: false,
        passwordReset: false,
        invitationEmail: false,
      };
    }
  }

  /**
   * Ask the server to email a password-reset link — and learn what happened.
   *
   * Our own route, not Better Auth's `request-password-reset`: that one answers
   * the same neutral sentence whether the address is unknown, the send failed
   * or the mail went out. This one resolves only when the provider accepted the
   * message, and otherwise throws an `ApiError` whose body carries `error`:
   * `no_account` (404), `send_failed` (502), `too_many_requests` (429) or
   * `email_not_configured` (400). `lib/resetFlow.ts` turns those into copy.
   */
  async requestPasswordReset(email: string): Promise<void> {
    await this.request<unknown>("POST", "/api/password-reset/request", {
      body: { email },
    });
  }

  /**
   * Email an invitation's link to its address. Resolves when the provider took
   * the message; throws `ApiError` with body `error` = `send_failed` (502),
   * `email_not_configured` (400) or `invitation_not_pending` (410). Called
   * right after {@link inviteMember} — creating the invitation sends nothing by
   * itself, precisely so the admin can be told whether the email went out.
   */
  async sendInvitationEmail(invitationId: string): Promise<void> {
    await this.request<unknown>(
      "POST",
      `/api/invitations/${encodeURIComponent(invitationId)}/send`,
    );
  }

  /** Re-send the sign-up confirmation email for the signed-in address. */
  async sendVerificationEmail(email: string): Promise<void> {
    // The server builds its own link and ignores callbackURL, but Better Auth's
    // schema requires the field.
    await this.request<unknown>("POST", "/api/auth/send-verification-email", {
      body: { email, callbackURL: "/email-verified" },
    });
  }

  /**
   * Kick off a social sign-in and get the provider's authorization URL to open
   * in the system browser. `callbackURL` is where the server bounces the browser
   * after the OAuth callback (our /api/desktop-auth/finish handoff).
   */
  async socialSignInUrl(provider: "google", callbackURL: string): Promise<string> {
    const { data } = await this.request<{ url?: string; redirect?: boolean }>(
      "POST",
      "/api/auth/sign-in/social",
      { body: { provider, callbackURL } },
    );
    if (!data?.url) {
      throw new ApiError(500, "Server did not return an authorization URL");
    }
    return data.url;
  }

  /** Redeem the one-time handoff code for the session token + user. */
  async exchangeDesktopCode(code: string): Promise<{ user: AuthUser; token: string }> {
    const { data } = await this.request<{ token: string; user: AuthUser }>(
      "POST",
      "/api/desktop-auth/exchange",
      { body: { code } },
    );
    if (data.token) this.token = data.token;
    return { user: data.user, token: data.token };
  }

  /** Current session, or null if the token is missing/expired/revoked. */
  async getSession(): Promise<SessionInfo | null> {
    if (!this.token && !this.cookieSession) return null;
    try {
      const { data } = await this.request<{
        user: AuthUser;
        session: { activeOrganizationId?: string | null };
      } | null>("GET", "/api/auth/get-session");
      // Better Auth signals "no active session" with a literal `null` body — the
      // only response that should drop the stored token. A well-formed session
      // has a `user`. Anything else (an empty body, a proxy's HTML error page
      // that happened to return 200, an API contract drift) is NOT a trustworthy
      // "signed out" signal: throwing keeps the token so the caller can retry,
      // instead of logging the user out over a transient hiccup.
      if (data == null) return null;
      if (typeof data === "object" && (data as { user?: unknown }).user) {
        return {
          user: data.user,
          activeOrganizationId: data.session?.activeOrganizationId ?? null,
        };
      }
      throw new ApiError(0, "Unexpected get-session response shape");
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return null;
      throw e;
    }
  }

  // ---- Organizations (org plugin) -----------------------------------------

  async createOrganization(input: { name: string; slug: string }): Promise<Organization> {
    const { data } = await this.request<Organization>("POST", "/api/auth/organization/create", {
      body: input,
    });
    return data;
  }

  async listOrganizations(): Promise<Organization[]> {
    const { data } = await this.request<Organization[]>("GET", "/api/auth/organization/list");
    // Dedupe by id: a user can transiently hold more than one membership row for
    // the same org (invite + join code both add a member), which would otherwise
    // show the same vault twice in the switcher. See issue #14.
    const byId = new Map<string, Organization>();
    for (const org of data ?? []) if (!byId.has(org.id)) byId.set(org.id, org);
    return [...byId.values()];
  }

  async setActiveOrganization(organizationId: string): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/organization/set-active", {
      body: { organizationId },
    });
  }

  async listMembers(organizationId?: string): Promise<Member[]> {
    const { data } = await this.request<{ members: Member[] } | Member[]>(
      "GET",
      "/api/auth/organization/list-members",
      { query: organizationId ? { organizationId } : undefined },
    );
    return Array.isArray(data) ? data : (data?.members ?? []);
  }

  /** The org's live participant registry (humans now, agents from Phase 3) and
   *  the caller's own participant id. No user ids or emails are exposed. */
  async listParticipants(
    organizationId: string,
  ): Promise<{ participants: Participant[]; self: string | null }> {
    const { data } = await this.request<{ participants?: Participant[]; self?: string | null }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/participants`,
    );
    return { participants: data?.participants ?? [], self: data?.self ?? null };
  }

  // ---- Home (org portal) ----------------------------------------------------

  /** The org's Home page: banner, link tiles, Featured pages and News (any member). */
  async getOrgHome(organizationId: string): Promise<OrgHome> {
    const { data } = await this.request<Partial<OrgHome> | undefined>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/home`,
    );
    return {
      banner: data?.banner ?? null,
      linkGroups: Array.isArray(data?.linkGroups) ? data.linkGroups : [],
      featured: Array.isArray(data?.featured) ? data.featured : [],
      news: Array.isArray(data?.news) ? data.news : [],
      updatedAt: data?.updatedAt ?? null,
      canEdit: data?.canEdit === true,
    };
  }

  /**
   * Owner/admin: replace the org's Home in full. With `ifUpdatedAt` the server
   * refuses (409 `home_changed`) when Home changed since it was read, so a
   * save never undoes a post an agent made meanwhile.
   */
  async putOrgHome(
    organizationId: string,
    home: {
      banner: { title: string; body: string } | null;
      linkGroups: unknown[];
      featured: unknown[];
      news: unknown[];
    },
    ifUpdatedAt?: string | null,
  ): Promise<void> {
    const body = ifUpdatedAt === undefined ? home : { ...home, ifUpdatedAt };
    await this.request("PUT", `/api/orgs/${encodeURIComponent(organizationId)}/home`, { body });
  }

  /** What the caller sees in this org, and why (any member). Visibility only. */
  async featuresMe(organizationId: string): Promise<ResolvedFeatures> {
    const { data } = await this.request<ResolvedFeatures>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/features/me`);
    return data;
  }

  /** Owner/admin: the catalog and the org's whole feature config. */
  async getFeatureConfig(organizationId: string): Promise<FeatureConfig> {
    const { data } = await this.request<FeatureConfig>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/features`);
    return data;
  }

  /** Owner/admin: replace the sections the patch names; returns the saved config. */
  async putFeatureConfig(organizationId: string, patch: FeatureConfigPatch): Promise<FeatureConfig> {
    const { data } = await this.request<FeatureConfig>("PUT", `/api/orgs/${encodeURIComponent(organizationId)}/features`, {
      body: patch,
    });
    return data;
  }

  /** Owner/admin: what one member sees ("Preview as"). */
  async featurePreview(organizationId: string, userId: string): Promise<ResolvedFeatures> {
    const { data } = await this.request<ResolvedFeatures>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/features/preview?userId=${encodeURIComponent(userId)}`,
    );
    return data;
  }

  /** A knowledge base's settings (owners/admins and the team's leads). */
  async getKnowledgeBaseSettings(folderId: string): Promise<KbSettingsView> {
    const { data } = await this.request<KbSettingsView>(
      "GET",
      `/api/knowledge-bases/${encodeURIComponent(folderId)}/settings`,
    );
    return data;
  }

  /** Space settings › Verified pages: does renaming a verified page in this space send it back to review? */
  async getRenameReview(vaultId: string, teamGroupId: string | null): Promise<RenameReviewView> {
    const q = teamGroupId ? `?teamGroupId=${encodeURIComponent(teamGroupId)}` : "";
    const { data } = await this.request<RenameReviewView>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/rename-review${q}`);
    return data;
  }

  async putRenameReview(vaultId: string, teamGroupId: string | null, renamesNeedReview: boolean): Promise<RenameReviewView> {
    const q = teamGroupId ? `?teamGroupId=${encodeURIComponent(teamGroupId)}` : "";
    const { data } = await this.request<RenameReviewView>("PUT", `/api/vaults/${encodeURIComponent(vaultId)}/rename-review${q}`, {
      body: { renamesNeedReview },
    });
    return data;
  }

  /** Space settings › Admins: who runs a team's space; `directory` adds the workspace's people. */
  async getSpaceAdmins(orgId: string, groupId: string, opts: { directory?: boolean } = {}): Promise<SpaceAdminsView> {
    const { data } = await this.request<SpaceAdminsView>(
      "GET",
      `/api/orgs/${encodeURIComponent(orgId)}/spaces/${encodeURIComponent(groupId)}/admins${opts.directory ? "?directory=1" : ""}`,
    );
    return data;
  }

  /** Make a workspace member an admin of a team's space; answers the new list. */
  async addSpaceAdmin(orgId: string, groupId: string, userId: string): Promise<SpaceAdminsView> {
    const { data } = await this.request<SpaceAdminsView>(
      "POST",
      `/api/orgs/${encodeURIComponent(orgId)}/spaces/${encodeURIComponent(groupId)}/admins`,
      { body: { userId } },
    );
    return data;
  }

  /** Remove an added admin of a team's space; answers the new list. */
  async removeSpaceAdmin(orgId: string, groupId: string, userId: string): Promise<SpaceAdminsView> {
    const { data } = await this.request<SpaceAdminsView>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(orgId)}/spaces/${encodeURIComponent(groupId)}/admins/${encodeURIComponent(userId)}`,
    );
    return data;
  }

  /** Replace a knowledge base's settings in full; the answer is the new view (plus the sweep's counts). */
  async putKnowledgeBaseSettings(folderId: string, settings: KbSettings): Promise<KbSettingsView> {
    const { data } = await this.request<KbSettingsView>(
      "PUT",
      `/api/knowledge-bases/${encodeURIComponent(folderId)}/settings`,
      { body: settings },
    );
    return data;
  }

  /** Owner/admin: the org's freshness policy (an empty one until written). */
  async getGovernance(organizationId: string): Promise<StoredGovernance> {
    const { data } = await this.request<StoredGovernance>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/governance`);
    return data;
  }

  /** Owner/admin: replace the policy in full; the server sweeps and returns the counts. */
  async putGovernance(organizationId: string, policy: GovernancePolicy): Promise<StoredGovernance> {
    const { data } = await this.request<StoredGovernance>("PUT", `/api/orgs/${encodeURIComponent(organizationId)}/governance`, {
      body: policy,
    });
    return data;
  }

  /** Owner/admin: folders marked as managed spaces. */
  async listManagedFolders(organizationId: string): Promise<ManagedFolder[]> {
    const { data } = await this.request<{ managedFolders: ManagedFolder[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/managed-folders`,
    );
    return Array.isArray(data?.managedFolders) ? data.managedFolders : [];
  }

  /** Frontmatter `type` values with readable-note counts, most used first. */
  async listTypes(
    vaultId: string,
    scope: { teamGroupId?: string; folderId?: string; subteams?: 1 } = {},
  ): Promise<TypeCount[]> {
    const query: Record<string, string> = {};
    if (scope.teamGroupId) query.teamGroupId = scope.teamGroupId;
    if (scope.teamGroupId && scope.subteams) query.subteams = "1";
    if (scope.folderId) query.folderId = scope.folderId;
    const { data } = await this.request<{ types: TypeCount[] }>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/types`, { query });
    return Array.isArray(data?.types) ? data.types : [];
  }

  /** Groups and departments that reach something the caller can read. */
  async listTeams(organizationId: string): Promise<TeamRow[]> {
    const { data } = await this.request<{ teams: TeamRow[] }>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/teams`);
    return Array.isArray(data?.teams) ? data.teams : [];
  }

  /**
   * The caller's team spaces from the team tree: their own teams, the teams
   * above them and, under a team they lead, everything below it.
   */
  async listTeamSpaces(organizationId: string): Promise<TeamSpaceRow[]> {
    const { data } = await this.request<{ spaces: TeamSpaceRow[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/team-spaces`,
    );
    return Array.isArray(data?.spaces) ? data.spaces : [];
  }

  /** A team's linked home in this vault: where it sits, who leads it, and its pages by kind. */
  async teamHome(vaultId: string, groupId: string): Promise<TeamHome> {
    const { data } = await this.request<TeamHome>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/team-spaces/${encodeURIComponent(groupId)}/home`,
    );
    return data;
  }

  /** Factories in this vault the caller may view. */
  async listFactories(vaultId: string): Promise<FactorySummary[]> {
    const { data } = await this.request<{ factories: FactorySummary[] }>("GET", `/api/factories?vaultId=${encodeURIComponent(vaultId)}`);
    return Array.isArray(data?.factories) ? data.factories : [];
  }

  /** Connected sources the caller may see. Owners/admins only: a member gets 403. */
  async listSources(organizationId: string): Promise<SourceSummary[]> {
    const { data } = await this.request<{ sources: SourceSummary[] }>(
      "GET",
      `/api/sources?orgId=${encodeURIComponent(organizationId)}`,
    );
    return Array.isArray(data?.sources) ? data.sources : [];
  }

  /** Same list, full rows (the factory review page). */
  async listFactoryInfo(vaultId: string): Promise<FactoryInfo[]> {
    const { data } = await this.request<{ factories: FactoryInfo[] }>("GET", `/api/factories?vaultId=${encodeURIComponent(vaultId)}`);
    return Array.isArray(data?.factories) ? data.factories : [];
  }

  /** A factory's requests, newest first, each with its attempts. */
  async listFactoryRequests(factoryId: string): Promise<FactoryRequest[]> {
    const { data } = await this.request<{ requests: FactoryRequest[] }>(
      "GET",
      `/api/factories/${encodeURIComponent(factoryId)}/requests?limit=100`,
    );
    return Array.isArray(data?.requests) ? data.requests : [];
  }

  /** One request's trace: attempts, sources, draft (withheld when restricted), review, receipt. */
  async getFactoryTrace(factoryId: string, requestId: string): Promise<FactoryTrace> {
    const { data } = await this.request<FactoryTrace>(
      "GET",
      `/api/factories/${encodeURIComponent(factoryId)}/requests/${encodeURIComponent(requestId)}`,
    );
    return data;
  }

  async submitFactoryRequest(factoryId: string, inputs: Record<string, string>, idempotencyKey: string): Promise<FactoryRequest> {
    const { data } = await this.request<{ request: FactoryRequest }>("POST", `/api/factories/${encodeURIComponent(factoryId)}/requests`, {
      body: { via: "ui", inputs, idempotencyKey },
    });
    return data.request;
  }

  /** Approve (publishes into the output folder) or reject the draft the reviewer saw. */
  async reviewFactoryRequest(
    factoryId: string,
    requestId: string,
    input: { decision: "approve" | "reject"; expectedRevision: string; reason?: string },
  ): Promise<{ decision: string; receipt: { id: number; status: string } | null }> {
    const { data } = await this.request<{ decision: string; receipt: { id: number; status: string } | null }>(
      "POST",
      `/api/factories/${encodeURIComponent(factoryId)}/requests/${encodeURIComponent(requestId)}/reviews`,
      { body: input },
    );
    return data;
  }

  async retryFactoryRequest(factoryId: string, requestId: string): Promise<void> {
    await this.request<unknown>("POST", `/api/factories/${encodeURIComponent(factoryId)}/requests/${encodeURIComponent(requestId)}/retry`);
  }

  /** Keep a rejected draft as an eval case, so the next recipe is checked against it. */
  async saveFactoryEvalCase(factoryId: string, requestId: string, reason: string | null): Promise<void> {
    await this.request<unknown>("POST", `/api/factories/${encodeURIComponent(factoryId)}/requests/${encodeURIComponent(requestId)}/eval-case`, {
      body: reason ? { reason } : {},
    });
  }

  /** One page of the middle list column (newest edit first). */
  async listNotesPage(vaultId: string, q: NoteListQuery): Promise<NoteListPage> {
    const params = new URLSearchParams({ sort: "updated" });
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") params.set(k, String(v));
    const { data } = await this.request<NoteListPage>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/notes-list?${params}`);
    return { items: Array.isArray(data?.items) ? data.items : [], nextCursor: data?.nextCursor ?? null, total: Number(data?.total ?? 0) };
  }

  // ── saved filters (the sidebar's Filters group) ─────────────────────────────

  /** The caller's own saved filters in this workspace, oldest first. */
  async listFilters(vaultId: string): Promise<SavedFilter[]> {
    const { data } = await this.request<{ filters: SavedFilter[] }>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/filters`);
    return Array.isArray(data?.filters) ? data.filters : [];
  }

  /** What a rule can be about: the types, tags, teams and owners of the pages this person can open. */
  async filterOptions(vaultId: string): Promise<FilterOptions> {
    const { data } = await this.request<FilterOptions>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/filters/options`);
    const list = <T,>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
    return { types: list(data?.types), tags: list(data?.tags), teams: list(data?.teams), owners: list(data?.owners) };
  }

  /** How many pages these rules match, inside the same space scope the list takes. */
  async countFilter(
    vaultId: string,
    rules: Pick<FilterRule, "field" | "op" | "value">[],
    scope: { teamGroupId?: string; folderId?: string; subteams?: 1 } = {},
  ): Promise<number> {
    const { data } = await this.request<{ total: number }>("POST", `/api/vaults/${encodeURIComponent(vaultId)}/filters/count`, {
      body: { rules, ...(scope.folderId ? { folderId: scope.folderId } : {}), ...(scope.teamGroupId ? { teamGroupId: scope.teamGroupId } : {}), ...(scope.subteams ? { subteams: true } : {}) },
    });
    return Number(data?.total ?? 0);
  }

  /** Save a filter: a new one, or with `id` the changed name and rules of one the caller has. */
  async saveFilter(vaultId: string, filter: { id?: string; name: string; rules: Pick<FilterRule, "field" | "op" | "value">[] }): Promise<SavedFilter> {
    const base = `/api/vaults/${encodeURIComponent(vaultId)}/filters`;
    const { data } = await this.request<SavedFilter>(filter.id ? "PUT" : "POST", filter.id ? `${base}/${encodeURIComponent(filter.id)}` : base, {
      body: { name: filter.name, rules: filter.rules },
    });
    return data as SavedFilter;
  }

  async deleteFilter(vaultId: string, id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/vaults/${encodeURIComponent(vaultId)}/filters/${encodeURIComponent(id)}`);
  }

  // ── page types (a type is its set of properties) ────────────────────────────

  /** The types this workspace set up, and whether the caller may change them (owners and admins). */
  async listPageTypes(vaultId: string): Promise<{ types: PageType[]; canEdit: boolean }> {
    const { data } = await this.request<{ types: PageType[]; canEdit: boolean }>("GET", `/api/vaults/${encodeURIComponent(vaultId)}/page-types`);
    return { types: Array.isArray(data?.types) ? data.types : [], canEdit: data?.canEdit === true };
  }

  /** How many of the caller's untyped pages a draft would file, and how many carry only some of its required properties. */
  async previewPageType(vaultId: string, draft: { name: string; properties: PageTypeProperty[] }): Promise<{ filed: number; partial: number }> {
    const { data } = await this.request<{ filed: number; partial: number }>("POST", `/api/vaults/${encodeURIComponent(vaultId)}/page-types/preview`, {
      body: draft,
    });
    return { filed: Number(data?.filed ?? 0), partial: Number(data?.partial ?? 0) };
  }

  /** Save a type under its name (a new one, or its properties replaced). */
  async savePageType(vaultId: string, draft: { name: string; properties: PageTypeProperty[] }): Promise<PageType> {
    const key = draft.name.trim().toLowerCase();
    const { data } = await this.request<PageType>("PUT", `/api/vaults/${encodeURIComponent(vaultId)}/page-types/${encodeURIComponent(key)}`, {
      body: draft,
    });
    return data as PageType;
  }

  async deletePageType(vaultId: string, key: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/vaults/${encodeURIComponent(vaultId)}/page-types/${encodeURIComponent(key)}`);
  }

  /**
   * Set (or, with `null`, clear) one flat frontmatter property of a note: the
   * table/board views' write. The server plans one minimal span edit under the
   * doc lock; `changed` is false when the value was already there.
   */
  async setNoteProperty(
    docId: string,
    key: string,
    value: string | null,
    opts: { editVerified?: boolean } = {},
  ): Promise<{ revision: string; changed: boolean }> {
    // `editVerified` only for a verified page this person unlocked with Edit (the server refuses
    // a locked page without it, 409 `verified_locked`).
    const { data } = await this.request<{ revision: string; changed: boolean }>(
      "PUT",
      `/api/notes/${encodeURIComponent(docId)}/property`,
      { body: opts.editVerified ? { key, value, editVerified: true } : { key, value } },
    );
    return { revision: String(data?.revision ?? ""), changed: Boolean(data?.changed) };
  }

  /**
   * Full-text search over the notes this person can read in a vault (title and
   * body). Snippets are plain text; `matches` are UTF-16 [start, end) offsets.
   */
  async searchVault(
    vaultId: string,
    q: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<VaultSearchPage> {
    const params = new URLSearchParams({ q, limit: String(opts.limit ?? 20) });
    if (opts.cursor) params.set("cursor", opts.cursor);
    const { data } = await this.request<VaultSearchPage>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/search?${params}`,
    );
    return { items: Array.isArray(data?.items) ? data.items : [], nextCursor: data?.nextCursor ?? null, total: Number(data?.total ?? 0) };
  }

  /** How a page is used: views, people, helpful votes, recent activity (names only for its owner and admins). */
  async pageActivity(docId: string, days: 7 | 30 | 90 = 30): Promise<PageActivity> {
    const { data } = await this.request<PageActivity>("GET", `/api/notes/${encodeURIComponent(docId)}/activity`, {
      query: { days: String(days) },
    });
    return data;
  }

  /** Say whether a page was helpful (null takes the vote back); a note only goes with a "no". */
  async setPageFeedback(docId: string, helpful: boolean | null, note?: string | null): Promise<{ helpful: boolean | null }> {
    const { data } = await this.request<{ helpful: boolean | null }>("PUT", `/api/notes/${encodeURIComponent(docId)}/feedback`, {
      body: { helpful, ...(note ? { note } : {}) },
    });
    return data;
  }

  /** Count a view of a page (one per visit); used for a knowledge base page's published side. */
  async recordPageView(docId: string): Promise<void> {
    await this.request("POST", `/api/notes/${encodeURIComponent(docId)}/view`, { body: {} });
  }

  /** The workspace Usage report (owners and admins). */
  async orgUsage(orgId: string, days: 7 | 30 | 90 = 30): Promise<UsageReport> {
    const { data } = await this.request<UsageReport>("GET", `/api/orgs/${encodeURIComponent(orgId)}/usage`, {
      query: { days: String(days) },
    });
    return data;
  }

  // ---- Settings › System -------------------------------------------------
  private systemPath(orgId: string, rest: string): string {
    return `/api/orgs/${encodeURIComponent(orgId)}/system/${rest}`;
  }

  async systemAccess(orgId: string): Promise<SystemAccess> {
    return (await this.request<SystemAccess>("GET", this.systemPath(orgId, "access"))).data;
  }

  async systemOverview(orgId: string, days = 30): Promise<SystemOverview> {
    return (await this.request<SystemOverview>("GET", this.systemPath(orgId, "overview"), { query: { days: String(days) } })).data;
  }

  async systemProblems(orgId: string, days: number, level: SystemProblemLevel | null): Promise<SystemProblem[]> {
    const { data } = await this.request<{ problems: SystemProblem[] }>("GET", this.systemPath(orgId, "problems"), {
      query: { days: String(days), level: level ?? undefined },
    });
    return data.problems;
  }

  async systemProblem(orgId: string, id: string): Promise<SystemProblem & { support: string }> {
    return (await this.request<SystemProblem & { support: string }>("GET", this.systemPath(orgId, `problems/${encodeURIComponent(id)}`))).data;
  }

  async systemAudit(orgId: string, filter: SystemAuditFilter, cursor?: string | null): Promise<SystemAuditPage> {
    const { data } = await this.request<SystemAuditPage>("GET", this.systemPath(orgId, "audit"), {
      query: {
        days: String(filter.days),
        area: filter.area ?? undefined,
        actor: filter.actor ?? undefined,
        cursor: cursor ?? undefined,
      },
    });
    return data;
  }

  /** A plain-text download (the log file, the audit CSV), with the same credentials as every call. */
  private async systemText(orgId: string, rest: string, query: Record<string, string | undefined> = {}): Promise<string> {
    const url = new URL(this.baseUrl + this.systemPath(orgId, rest));
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url.toString(), { method: "GET", headers: this.baseHeaders() });
    const text = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string") msg = parsed.error;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, msg);
    }
    return text;
  }

  async systemLog(orgId: string): Promise<string> {
    return this.systemText(orgId, "log");
  }

  async systemAuditCsv(orgId: string, filter: SystemAuditFilter): Promise<string> {
    return this.systemText(orgId, "audit.csv", {
      days: String(filter.days),
      area: filter.area ?? undefined,
      actor: filter.actor ?? undefined,
    });
  }

  async systemMonitoring(orgId: string): Promise<SystemMonitoring> {
    return (await this.request<SystemMonitoring>("GET", this.systemPath(orgId, "monitoring"))).data;
  }

  async mintSystemMetricsToken(orgId: string, name: string): Promise<{ id: string; token: string; prefix: string; name: string; createdAt: string }> {
    return (
      await this.request<{ id: string; token: string; prefix: string; name: string; createdAt: string }>("POST", this.systemPath(orgId, "metrics-tokens"), {
        body: { name },
      })
    ).data;
  }

  async revokeSystemMetricsToken(orgId: string, id: string): Promise<void> {
    await this.request("DELETE", this.systemPath(orgId, `metrics-tokens/${encodeURIComponent(id)}`));
  }

  async systemAlerts(orgId: string): Promise<SystemAlerts> {
    return (await this.request<SystemAlerts>("GET", this.systemPath(orgId, "alerts"))).data;
  }

  async setSystemAlerts(orgId: string, enabled: boolean, storagePct: number): Promise<SystemAlerts> {
    return (await this.request<SystemAlerts>("PUT", this.systemPath(orgId, "alerts"), { body: { enabled, storagePct } })).data;
  }
  // ---- Settings › System › Search index -----------------------------------
  async embeddingSettings(orgId: string): Promise<EmbeddingSettings> {
    return (await this.request<EmbeddingSettings>("GET", `/api/orgs/${encodeURIComponent(orgId)}/embeddings/settings`)).data;
  }

  async setEmbeddingSettings(orgId: string, patch: EmbeddingSettingsPatch): Promise<EmbeddingSettings> {
    return (await this.request<EmbeddingSettings>("PUT", `/api/orgs/${encodeURIComponent(orgId)}/embeddings/settings`, { body: patch })).data;
  }

  async embeddingStatus(orgId: string): Promise<EmbeddingStatus> {
    return (await this.request<EmbeddingStatus>("GET", `/api/orgs/${encodeURIComponent(orgId)}/embeddings/status`)).data;
  }

  async passageIndex(orgId: string): Promise<PassageIndexStatus> {
    return (await this.request<PassageIndexStatus>("GET", this.systemPath(orgId, "passage-index"))).data;
  }

  async startPassageBackfill(orgId: string): Promise<{ queued: number; status: PassageIndexStatus }> {
    return (await this.request<{ queued: number; status: PassageIndexStatus }>("POST", this.systemPath(orgId, "passage-index/backfill"))).data;
  }

  /** The readable notes whose wikilinks resolve to this one (server stand-in for the desktop index). */
  async noteBacklinks(vaultId: string, docId: string): Promise<{ items: NoteBacklink[]; truncated: boolean }> {
    const { data } = await this.request<{ items: NoteBacklink[]; truncated: boolean }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/notes/${encodeURIComponent(docId)}/backlinks`,
    );
    return { items: Array.isArray(data?.items) ? data.items : [], truncated: !!data?.truncated };
  }

  /**
   * The icon and type of some pages (the Properties side panel's relationship cards). Only the ids
   * this person can open come back, at most 100 a call.
   */
  async pageFaces(vaultId: string, docIds: readonly string[]): Promise<PageFaceRow[]> {
    if (docIds.length === 0) return [];
    const { data } = await this.request<{ faces: PageFaceRow[] }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/page-faces?ids=${docIds.slice(0, 100).map(encodeURIComponent).join(",")}`,
    );
    return Array.isArray(data?.faces) ? data.faces : [];
  }

  /** Your settings › Connections: the AI tools acting as the caller in this workspace. */
  async myConnections(organizationId: string): Promise<MyConnections> {
    const { data } = await this.request<MyConnections>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/connections/me`);
    return { mcpUrl: data?.mcpUrl ?? "", ownToolsAllowed: data?.ownToolsAllowed !== false, connections: Array.isArray(data?.connections) ? data.connections : [] };
  }

  /** Sign a tool out (`signin`) or revoke a personal token (`token`); answers the new list. */
  async disconnectMyConnection(organizationId: string, kind: "signin" | "token", id: string): Promise<MyConnections> {
    const { data } = await this.request<MyConnections>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/connections/me/${kind}/${encodeURIComponent(id)}`,
    );
    return { mcpUrl: data?.mcpUrl ?? "", ownToolsAllowed: data?.ownToolsAllowed !== false, connections: Array.isArray(data?.connections) ? data.connections : [] };
  }

  /** The admin Connections page in one read (owner/admin). */
  async connectionsOverview(organizationId: string): Promise<ConnectionsOverview> {
    const { data } = await this.request<ConnectionsOverview>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/connections`);
    return data as ConnectionsOverview;
  }

  /** Set whose AI people can use; "company_only" signs people's own tools out. */
  async setPersonalTools(
    organizationId: string,
    personalTools: PersonalTools,
  ): Promise<{ signedOut: { tools: number; people: number }; overview: ConnectionsOverview }> {
    const { data } = await this.request<{ signedOut: { tools: number; people: number }; overview: ConnectionsOverview }>(
      "PUT",
      `/api/orgs/${encodeURIComponent(organizationId)}/connections/ai`,
      { body: { personalTools } },
    );
    return data as { signedOut: { tools: number; people: number }; overview: ConnectionsOverview };
  }

  /** Store the workspace's Anthropic key for the Ask (null removes it). Never answers the key. */
  async setAskKey(organizationId: string, key: string | null): Promise<ConnectionsOverview> {
    const path = `/api/orgs/${encodeURIComponent(organizationId)}/connections/ai/key`;
    const { data } = key === null
      ? await this.request<{ overview: ConnectionsOverview }>("DELETE", path)
      : await this.request<{ overview: ConnectionsOverview }>("PUT", path, { body: { key } });
    return (data as { overview: ConnectionsOverview }).overview;
  }

  /** The caller's own "Your helper" prefs (the defaults when they never saved any). */
  async getHelperPrefs(): Promise<HelperPrefsResponse> {
    const { data } = await this.request<HelperPrefsResponse>("GET", "/api/me/helper");
    return data;
  }

  /** Replace the caller's "Your helper" prefs in full; refusals are `ApiError`s with `{ error, code }`. */
  async putHelperPrefs(prefs: HelperPrefsWire): Promise<HelperPrefsResponse> {
    const { data } = await this.request<HelperPrefsResponse>("PUT", "/api/me/helper", { body: prefs });
    return data;
  }

  /** Whether this server's web Ask is on, and allowed for this org. */
  async askStatus(organizationId: string): Promise<AskStatus> {
    const { data } = await this.request<AskStatus>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/ask/status`);
    return { configured: !!data?.configured, model: data?.model ?? null, allowed: !!data?.allowed };
  }

  /**
   * Ask the org's model about this vault (and the open note). The server never
   * writes; `suggestions` are edits for the caller to apply. Refusals are
   * `ApiError`s whose body carries `error` (and `reason` for egress).
   */
  async ask(
    organizationId: string,
    body: {
      question: string;
      vaultId: string;
      docId?: string;
      /** Text from the open note the question is about (must be in the text the model may see of it). */
      selection?: string;
      history?: AskHistoryTurn[];
      since?: "last_read";
    },
  ): Promise<AskReply> {
    const { data } = await this.request<AskReply>("POST", `/api/orgs/${encodeURIComponent(organizationId)}/ask`, {
      body,
      timeoutMs: 120_000,
    });
    return askReplyOf(data);
  }

  /**
   * {@link ask}, streamed (`Accept: text/event-stream`, `lib/askStream.ts`):
   * the pages sent to the model and the answer's text go to `hooks` as they
   * arrive, and it resolves to the same reply `ask` would. A refusal before
   * the model, or a server that answers JSON anyway, is read exactly as `ask`
   * reads it. `signal` (Stop) aborts the request, and with it the model call.
   */
  async askStreamed(
    organizationId: string,
    body: Parameters<ApiClient["ask"]>[1],
    hooks: AskStreamHooks & { signal?: AbortSignal },
  ): Promise<AskReply> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      [ORIGIN_HEADER]: this.clientId,
    };
    try {
      headers.Origin = new URL(this.baseUrl).origin;
    } catch {
      /* leave unset */
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    // Today's 120 s budget for the whole answer, and the person's Stop.
    const controller = new AbortController();
    const stop = () => controller.abort(hooks.signal?.reason);
    if (hooks.signal?.aborted) stop();
    else hooks.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/orgs/${encodeURIComponent(organizationId)}/ask`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.ok && isEventStream(res.headers.get("content-type"))) return await readAskStream(res, hooks);
      const text = await res.text();
      let parsed: unknown = undefined;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      if (!res.ok) {
        const code = parsed && typeof parsed === "object" && "error" in parsed ? String((parsed as { error?: unknown }).error) : `HTTP ${res.status}`;
        throw new ApiError(res.status, code, parsed);
      }
      return askReplyOf(parsed as Partial<AskReply> | undefined);
    } finally {
      clearTimeout(timer);
      hooks.signal?.removeEventListener("abort", stop);
    }
  }

  /**
   * Record that the caller is viewing a note (`open`) or leaving it (`leave`),
   * and learn when they last read it before this visit and how many edit
   * sittings changed it since (both null when unknown). Behind the Ask's
   * "What changed since I last read it".
   */
  async recordNoteRead(docId: string, phase: "open" | "leave", opts: { keepalive?: boolean } = {}): Promise<NoteReadState> {
    const { data } = await this.request<NoteReadState>("POST", `/api/notes/${encodeURIComponent(docId)}/reads`, {
      body: { phase },
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
    return {
      lastReadAt: typeof data?.lastReadAt === "string" ? data.lastReadAt : null,
      edits: typeof data?.edits === "number" && Number.isFinite(data.edits) ? data.edits : null,
    };
  }

  /** The caller's own sidebar layout in this org. */
  async getSidebarPrefs(organizationId: string): Promise<SidebarPrefs> {
    const { data } = await this.request<SidebarPrefs>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/sidebar-prefs`);
    return data;
  }

  /** Replace the caller's own sidebar layout (order, hidden sections, pins). */
  async putSidebarPrefs(organizationId: string, prefs: SidebarPrefs): Promise<SidebarPrefs> {
    const { data } = await this.request<SidebarPrefs>("PUT", `/api/orgs/${encodeURIComponent(organizationId)}/sidebar-prefs`, {
      body: { order: prefs.order, hidden: prefs.hidden, pinned: prefs.pinned },
    });
    return data;
  }

  /** Owner/admin: the org's groups and departments with their member ids. */
  async listOrgGroups(organizationId: string): Promise<OrgGroup[]> {
    const { data } = await this.request<{ groups: OrgGroup[] }>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/groups`);
    return Array.isArray(data?.groups) ? data.groups : [];
  }

  /** Owner/admin: replace a department's stewards. 400 `not_in_department` for anyone outside it. */
  async setGroupStewards(organizationId: string, groupId: string, userIds: string[]): Promise<string[]> {
    const { data } = await this.request<{ stewards?: string[] }>(
      "PUT",
      `/api/orgs/${encodeURIComponent(organizationId)}/groups/${encodeURIComponent(groupId)}/stewards`,
      { body: { userIds } },
    );
    return Array.isArray(data?.stewards) ? data.stewards : userIds;
  }

  /** Owner/admin: a team's Part of and Lead, as fixed and as the directory says them. */
  async getGroupPlacement(organizationId: string, groupId: string): Promise<GroupPlacement> {
    const { data } = await this.request<GroupPlacement>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/groups/${encodeURIComponent(groupId)}/placement`,
    );
    return data;
  }

  /** Owner/admin: fix a team's Part of / Lead, or hand it back to the directory. 409 `team_loop`, 400 `not_a_member`. */
  async setGroupPlacement(organizationId: string, groupId: string, change: PlacementChangeBody): Promise<GroupPlacement> {
    const { data } = await this.request<GroupPlacement>(
      "PUT",
      `/api/orgs/${encodeURIComponent(organizationId)}/groups/${encodeURIComponent(groupId)}/placement`,
      { body: change },
    );
    return data;
  }

  /** Owner/admin: the org's SCIM tokens (prefix and last use only). */
  async listScimTokens(organizationId: string): Promise<ScimTokenInfo[]> {
    const { data } = await this.request<{ tokens?: ScimTokenInfo[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/scim-tokens`,
    );
    return Array.isArray(data?.tokens) ? data.tokens : [];
  }

  /** Owner/admin: mint a SCIM token. The plaintext comes back here once and never again. */
  async mintScimToken(organizationId: string, name: string): Promise<MintedScimToken> {
    const { data } = await this.request<MintedScimToken>("POST", `/api/orgs/${encodeURIComponent(organizationId)}/scim-tokens`, {
      body: { name },
    });
    return data;
  }

  /** Owner/admin: revoke (delete) a SCIM token; the identity provider stops syncing with it at once. */
  async revokeScimToken(organizationId: string, tokenId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/scim-tokens/${encodeURIComponent(tokenId)}`,
    );
  }

  /** Owner/admin: mark a folder managed, or replace its owner and lists. `null` lists follow the vault's allowlist. */
  async putManagedFolder(
    organizationId: string,
    folderId: string,
    body: { ownerGroupId: string | null; allowedModels: string[] | null; allowedTools: string[] | null },
  ): Promise<void> {
    await this.request<unknown>(
      "PUT",
      `/api/orgs/${encodeURIComponent(organizationId)}/managed-folders/${encodeURIComponent(folderId)}`,
      { body },
    );
  }

  /** Owner/admin: stop managing a folder. */
  async deleteManagedFolder(organizationId: string, folderId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/managed-folders/${encodeURIComponent(folderId)}`,
    );
  }

  /** Owner/admin: the models and tools managed content may reach. */
  async getEgressAllowlist(organizationId: string): Promise<EgressAllowlist> {
    const { data } = await this.request<EgressAllowlist>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/egress-allowlist`);
    return { models: Array.isArray(data?.models) ? data.models : [], tools: Array.isArray(data?.tools) ? data.tools : [] };
  }

  /** Owner/admin: replace the allowlist in full; the answer is the stored list. */
  async putEgressAllowlist(organizationId: string, list: EgressAllowlist): Promise<EgressAllowlist> {
    const { data } = await this.request<EgressAllowlist>("PUT", `/api/orgs/${encodeURIComponent(organizationId)}/egress-allowlist`, {
      body: list,
    });
    return { models: Array.isArray(data?.models) ? data.models : [], tools: Array.isArray(data?.tools) ? data.tools : [] };
  }

  /** Owner/admin: the newest egress audit rows (allowed and refused), at most `limit` (1–500). */
  async listEgressAudit(organizationId: string, limit = 200): Promise<EgressAuditEntry[]> {
    const { data } = await this.request<{ entries?: EgressAuditEntry[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/egress-audit?limit=${limit}`,
    );
    return Array.isArray(data?.entries) ? data.entries : [];
  }

  /** Owner/admin: service identities, revoked ones included. */
  async listServiceIdentities(organizationId: string): Promise<ServiceIdentity[]> {
    const { data } = await this.request<{ identities?: ServiceIdentity[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities`,
    );
    return Array.isArray(data?.identities) ? data.identities : [];
  }

  /** Owner/admin: a new service identity (and its agent participant). 409 `duplicate_agent_name`. */
  async createServiceIdentity(
    organizationId: string,
    body: { name: string; maxPermission: "view" | "edit"; groupId: string | null; folderIds: string[] },
  ): Promise<ServiceIdentity> {
    const { data } = await this.request<ServiceIdentity>(
      "POST",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities`,
      { body },
    );
    return data;
  }

  /** Owner/admin: revoke an identity, its tokens and its participant. One-way. */
  async revokeServiceIdentity(organizationId: string, identityId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities/${encodeURIComponent(identityId)}`,
    );
  }

  /** Owner/admin: a service identity's agent Access grants, named. */
  async listServiceIdentityGrants(organizationId: string, identityId: string): Promise<AgentGrantInfo[]> {
    const { data } = await this.request<{ grants?: AgentGrantInfo[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities/${encodeURIComponent(identityId)}/grants`,
    );
    return Array.isArray(data?.grants) ? data.grants : [];
  }

  /** Owner/admin: an identity's tokens (metadata only). */
  async listServiceTokens(organizationId: string, identityId: string): Promise<ServiceToken[]> {
    const { data } = await this.request<{ tokens?: ServiceToken[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities/${encodeURIComponent(identityId)}/tokens`,
    );
    return Array.isArray(data?.tokens) ? data.tokens : [];
  }

  /** Owner/admin: mint a `svc_` token declaring a model (and optionally a tool). Plaintext once. */
  async mintServiceToken(
    organizationId: string,
    identityId: string,
    body: { model: string; tool: string | null },
  ): Promise<MintedServiceToken> {
    const { data } = await this.request<MintedServiceToken>(
      "POST",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities/${encodeURIComponent(identityId)}/tokens`,
      { body },
    );
    return data;
  }

  /** Owner/admin: revoke one service token. */
  async revokeServiceToken(organizationId: string, identityId: string, tokenId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/service-identities/${encodeURIComponent(identityId)}/tokens/${encodeURIComponent(tokenId)}`,
    );
  }

  /** Owner/admin: members with an unexpired session and when it last moved. */
  async listSignedInMembers(organizationId: string): Promise<SignedInMember[]> {
    const { data } = await this.request<{ signedInSessions?: SignedInMember[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/activity`,
    );
    return Array.isArray(data?.signedInSessions) ? data.signedInSessions : [];
  }

  /** One page of the "What's new" feed. 400 `filter_unsupported` / `invalid_cursor` on a bad ask. */
  async whatsNew(
    organizationId: string,
    filter: WhatsNewFilter,
    cursor?: string | null,
  ): Promise<WhatsNewPage> {
    const { data } = await this.request<Partial<WhatsNewPage> | undefined>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/whats-new`,
      { query: { filter, cursor: cursor ?? undefined } },
    );
    return { items: Array.isArray(data?.items) ? data.items : [], nextCursor: data?.nextCursor ?? null };
  }

  // ---- Needs review (freshness governance) ---------------------------------

  /** Pages the caller looks after that may be out of date (any member). */
  async needsReview(organizationId: string): Promise<NeedsReviewFeed> {
    const { data } = await this.request<Partial<NeedsReviewFeed> | undefined>(
      "GET",
      `/api/orgs/${encodeURIComponent(organizationId)}/needs-review`,
    );
    const c = data?.counts;
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      counts: {
        in_review: c?.in_review ?? 0,
        overdue: c?.overdue ?? 0,
        stale: c?.stale ?? 0,
        unapproved: c?.unapproved ?? 0,
        due: c?.due ?? 0,
        total: c?.total ?? 0,
      },
      truncated: data?.truncated === true,
    };
  }

  /**
   * The Inbox's "To sort": this person's new pages with no type (theirs and
   * their agents', the last 30 days, imports left out), each with a suggested
   * type. `scope` narrows it to a team or My notes, like a list.
   */
  async toSort(
    vaultId: string,
    scope: { teamGroupId?: string; folderId?: string; subteams?: 1 } = {},
  ): Promise<ToSortList> {
    const params = new URLSearchParams();
    if (scope.teamGroupId) params.set("teamGroupId", scope.teamGroupId);
    if (scope.folderId) params.set("folderId", scope.folderId);
    if (scope.subteams) params.set("subteams", "1");
    const qs = params.toString();
    const { data } = await this.request<Partial<ToSortList> | undefined>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/to-sort${qs ? `?${qs}` : ""}`,
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      items,
      total: typeof data?.total === "number" ? data.total : items.length,
      truncated: data?.truncated === true,
      types: Array.isArray(data?.types) ? data.types : [],
    };
  }

  /** Leave a page out of this person's "To sort" without giving it a type (or put it back). */
  async setInboxDismissed(docId: string, dismissed: boolean): Promise<void> {
    await this.request("PUT", `/api/notes/${encodeURIComponent(docId)}/inbox`, { body: { dismissed } });
  }

  /**
   * "Still accurate" (needs edit, 403 `no_write_access`) or snooze for this
   * person only (any reader, 1–90 days).
   */
  async reviewNote(docId: string, action: ReviewAction): Promise<void> {
    await this.request("POST", `/api/notes/${encodeURIComponent(docId)}/review`, { body: action });
  }

  /** How this note stays accurate: its effective rule, its own rule, the lifecycle and what the caller may do. */
  async getNoteVerification(docId: string): Promise<NoteVerification> {
    const { data } = await this.request<NoteVerification>("GET", `/api/notes/${encodeURIComponent(docId)}/verification`);
    return data;
  }

  /**
   * Set (or with `null`, clear) the page's own rule. Owner/admin, or the
   * note's author who may only make it stricter (403 with the reason).
   */
  async putNoteVerification(docId: string, rule: VerificationRule | null): Promise<NoteVerification> {
    const { data } = await this.request<NoteVerification>("PUT", `/api/notes/${encodeURIComponent(docId)}/verification`, {
      body: { rule },
    });
    return data;
  }

  /** Ask for a review, withdraw the request, retire the note or restore it. */
  async noteLifecycle(docId: string, action: LifecycleAction, message?: string): Promise<NoteVerification> {
    const { data } = await this.request<NoteVerification>("POST", `/api/notes/${encodeURIComponent(docId)}/lifecycle`, {
      body: message ? { action, message } : { action },
    });
    return data;
  }

  /**
   * The knowing "Edit page" on a verified page (needs edit): records the choice
   * and answers the view. The page stays Verified until a real change lands,
   * which the server then sends back to review.
   */
  async editVerifiedNote(docId: string): Promise<NoteVerification> {
    const { data } = await this.request<NoteVerification>("POST", `/api/notes/${encodeURIComponent(docId)}/verification/edit`);
    return data;
  }

  /** Register an agent participant (owner/admin). 409 `duplicate_agent_name` on a taken name. */
  async createAgentParticipant(
    organizationId: string,
    displayName: string,
    harness: "claude-code" | "codex-cli" | "gemini-cli" | "custom",
  ): Promise<Participant> {
    const { data } = await this.request<Participant>(
      "POST",
      `/api/orgs/${encodeURIComponent(organizationId)}/participants`,
      { body: { kind: "agent", displayName, harness } },
    );
    return data;
  }

  async inviteMember(input: {
    email: string;
    role: "member" | "admin" | "owner";
    organizationId?: string;
  }): Promise<Invitation> {
    const { data } = await this.request<Invitation>(
      "POST",
      "/api/auth/organization/invite-member",
      { body: input },
    );
    return data;
  }

  /** Invitations pending on the ACTIVE organization (admin view). */
  async listInvitations(organizationId?: string): Promise<Invitation[]> {
    const { data } = await this.request<{ invitations: Invitation[] } | Invitation[]>(
      "GET",
      "/api/auth/organization/list-invitations",
      { query: organizationId ? { organizationId } : undefined },
    );
    return Array.isArray(data) ? data : (data?.invitations ?? []);
  }

  /** Kill a pending invitation (owner/admin). The link stops working at once. */
  async cancelInvitation(invitationId: string): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/organization/cancel-invitation", {
      body: { invitationId },
    });
  }

  /**
   * What an invitation id names — vault, inviter, invited address, status.
   *
   * Public on the server (the id is the capability), so this works signed out
   * and on whatever server the app is currently pointed at. A bearer header
   * still rides along when we have one; the route ignores it.
   *
   * Throws `ApiError` 404 for an id the server doesn't know, which is what the
   * caller maps to "expired or already used" — an unknown id and a consumed
   * one must stay indistinguishable.
   */
  async previewInvitation(invitationId: string): Promise<InvitationPreview> {
    const { data } = await this.request<InvitationPreview>(
      "GET",
      `/api/invitations/${encodeURIComponent(invitationId)}/preview`,
    );
    return data;
  }

  /**
   * Invitations addressed to the signed-in user (invitee view).
   *
   * Our own `/api/invitations/mine` FIRST, Better Auth's route only as a 404
   * fallback for an older self-hosted server. Better Auth's
   * `list-user-invitations` answers 403 for any user whose email isn't
   * verified — which is every password sign-up — so the in-app invite inbox was
   * silently empty for exactly the people who most needed it.
   */
  async listUserInvitations(): Promise<Invitation[]> {
    try {
      const { data } = await this.request<{ invitations: Invitation[] } | Invitation[]>(
        "GET",
        "/api/invitations/mine",
      );
      return Array.isArray(data) ? data : (data?.invitations ?? []);
    } catch (e) {
      // Only a missing ROUTE falls back. A 403/500 from our own endpoint is a
      // real failure and must not be papered over with a call that returns 403
      // for the same user anyway.
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
    }
    const { data } = await this.request<{ invitations: Invitation[] } | Invitation[]>(
      "GET",
      "/api/auth/organization/list-user-invitations",
    );
    return Array.isArray(data) ? data : (data?.invitations ?? []);
  }

  async acceptInvitation(invitationId: string): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/organization/accept-invitation", {
      body: { invitationId },
    });
  }

  async rejectInvitation(invitationId: string): Promise<void> {
    await this.request<unknown>("POST", "/api/auth/organization/reject-invitation", {
      body: { invitationId },
    });
  }

  // ---- Join codes -----------------------------------------------------------

  /** The active vault's shareable join code (owner/admin; lazily created). */
  async getJoinCode(): Promise<string> {
    const { data } = await this.request<{ code: string }>("GET", "/api/orgs/join-code");
    return data.code;
  }

  /** A named vault's join code (owner/admin; lazily created). Independent of the session's active vault. */
  async getOrgJoinCode(organizationId: string): Promise<string> {
    const { data } = await this.request<{ code: string }>("GET", `/api/orgs/${encodeURIComponent(organizationId)}/join-code`);
    return data.code;
  }

  /** Join a vault by its shared code (any signed-in user). */
  async joinVault(code: string): Promise<{
    organizationId: string;
    name?: string;
    alreadyMember?: boolean;
  }> {
    const { data } = await this.request<{
      organizationId: string;
      name?: string;
      alreadyMember?: boolean;
    }>("POST", "/api/orgs/join", { body: { code } });
    return data;
  }

  /**
   * Permanently delete a vault and all its server data (owner only). The server
   * cascades members/note-collections/folders/notes/shares and purges the FK-less
   * CRDT stores. Throws ApiError 403 if the caller isn't the owner.
   * (The vault's server identity is the Better Auth organization id.)
   *
   * A vault on Pro is cancelled at the provider FIRST, at the period end; if
   * the provider refuses, nothing is deleted and this throws 502
   * `subscription_cancel_failed` (#111). On success `subscription` says when
   * the paid period runs out — until then it can be moved to another vault.
   */
  async deleteRemoteVault(organizationId: string): Promise<VaultDeleteResult> {
    const { data } = await this.request<VaultDeleteResult>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}`,
    );
    return data;
  }

  /**
   * Remove a member from a vault (owner/admin). The server deletes the
   * membership, purges any shares granted directly to that user, and force-closes
   * their live sync sockets so access is revoked immediately. Throws ApiError 403
   * if the caller lacks permission (e.g. an admin trying to remove another admin).
   */
  async removeMember(organizationId: string, userId: string): Promise<void> {
    await this.request<{ removed: boolean }>(
      "DELETE",
      `/api/orgs/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
    );
  }

  /**
   * Leave a vault you don't own (#121). The server drops the membership, purges
   * shares granted directly to you, unpins the vault from your sessions and
   * force-closes your live sync sockets — the same teardown as being removed by
   * an admin. Throws ApiError 409 `owner_cannot_leave` for the owner (their exit
   * is deleteRemoteVault) and 404 when you aren't a member.
   */
  async leaveVault(organizationId: string): Promise<void> {
    await this.request<{ left: boolean }>(
      "POST",
      `/api/orgs/${encodeURIComponent(organizationId)}/leave`,
    );
  }

  /**
   * Change a member's role (owner/admin). Same authz shape as removeMember:
   * an admin may only change plain members; nobody touches the owner or
   * themselves. The server force-closes the member's live sync sockets so the
   * new role applies immediately, not at token expiry.
   */
  async updateMemberRole(
    organizationId: string,
    userId: string,
    role: "member" | "admin",
  ): Promise<void> {
    await this.request<{ updated: boolean }>(
      "PATCH",
      `/api/orgs/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
      { body: { role } },
    );
  }

  // ---- MCP tokens ---------------------------------------------------------

  /** The MCP endpoint URL for this server (what an AI client connects to). */
  mcpUrl(): string {
    return `${this.baseUrl}/api/mcp`;
  }

  /** The caller's MCP tokens for the active vault (metadata only). */
  async listMcpTokens(): Promise<McpTokenRow[]> {
    return (await this.listMcpConnections()).tokens;
  }

  /**
   * The caller's MCP connections for the active vault: each token (with live
   * usage/activity metadata) plus the shared tool catalog every one can reach.
   */
  async listMcpConnections(): Promise<McpConnections> {
    const { data } = await this.request<McpConnections>("GET", "/api/mcp/tokens");
    return {
      tokens: (data.tokens ?? []).map((t) => ({ ...t, scopes: t.scopes ?? [] })),
      tools: data.tools ?? [],
      presets: data.presets ?? [],
      userTokenSunset: data.userTokenSunset ?? null,
    };
  }

  /**
   * Mint an agent token (owner/admin; ADR 0003). The `token` field is the
   * plaintext — shown once. New `user` tokens are refused server-side (410).
   */
  async createAgentMcpToken(
    body: AgentTokenRequest & { expiresInDays?: number },
  ): Promise<McpTokenRow & { token: string }> {
    const { data } = await this.request<McpTokenRow & { token: string }>(
      "POST",
      "/api/mcp/tokens",
      { body: { kind: "agent", ...body } },
    );
    return data;
  }

  async revokeMcpToken(id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/mcp/tokens/${encodeURIComponent(id)}`);
  }

  /** Push an agent token's expiry out (server default when `expiresInDays` is omitted). */
  async renewMcpToken(id: string, expiresInDays?: number): Promise<McpTokenRow> {
    const { data } = await this.request<McpTokenRow>(
      "POST",
      `/api/mcp/tokens/${encodeURIComponent(id)}/renew`,
      { body: expiresInDays === undefined ? {} : { expiresInDays } },
    );
    return data;
  }

  /** Replace an agent token (same participant + scopes); the old one is revoked. */
  async rotateMcpToken(id: string): Promise<McpTokenRow & { token: string }> {
    const { data } = await this.request<McpTokenRow & { token: string }>(
      "POST",
      `/api/mcp/tokens/${encodeURIComponent(id)}/rotate`,
    );
    return data;
  }

  /** Turn a user ("acts as you") token into an agent token (owner/admin). */
  async migrateMcpToken(
    id: string,
    body: AgentTokenRequest,
  ): Promise<McpTokenRow & { token: string; migratedFrom: string }> {
    const { data } = await this.request<McpTokenRow & { token: string; migratedFrom: string }>(
      "POST",
      `/api/mcp/tokens/${encodeURIComponent(id)}/migrate`,
      { body },
    );
    return data;
  }

  // ---- Public links ---------------------------------------------------------

  /**
   * Create-or-get the note's public browser link (`https://<server>/p/<token>`).
   * Repeated calls return the SAME url until it's revoked; gated server-side
   * like share management (owner/admin or the note's creator).
   */
  async createPublicLink(docId: string): Promise<PublicLink> {
    const { data } = await this.request<PublicLink>(
      "POST",
      `/api/notes/${encodeURIComponent(docId)}/public-link`,
    );
    return data;
  }

  /** The note's public link if one exists, else null. */
  async getPublicLink(docId: string): Promise<PublicLink | null> {
    const { data } = await this.request<{ link: PublicLink | null }>(
      "GET",
      `/api/notes/${encodeURIComponent(docId)}/public-link`,
    );
    return data.link ?? null;
  }

  /** Kill the note's public link — the old url 404s immediately. */
  async revokePublicLink(docId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/notes/${encodeURIComponent(docId)}/public-link`,
    );
  }

  // ---- Billing (subscription) ---------------------------------------------

  /**
   * Server billing capability. Public (no auth). Mirrors {@link getAuthMethods}'
   * capability-probe pattern: ANY failure (older/self-hosted server without the
   * endpoint, network error) is treated as "billing disabled" so the UI simply
   * hides all billing affordances and enforces no limits.
   */
  async getBillingConfig(): Promise<BillingConfig> {
    try {
      const { data } = await this.request<BillingConfig>("GET", "/api/billing/config");
      if (!data || data.enabled !== true) return { enabled: false };
      return { enabled: true, plans: data.plans, freeLimits: data.freeLimits };
    } catch {
      return { enabled: false };
    }
  }

  /** A vault's subscription state + seat usage (any member of the org). */
  async getOrgBilling(orgId: string): Promise<OrgBilling> {
    const { data } = await this.request<OrgBilling>(
      "GET",
      `/api/billing/orgs/${encodeURIComponent(orgId)}`,
    );
    return data;
  }

  /** Start a hosted checkout for the org; returns the URL to open (owner/admin). */
  async createBillingCheckout(
    orgId: string,
    interval: "month" | "year",
  ): Promise<{ url: string }> {
    const { data } = await this.request<{ url: string }>(
      "POST",
      `/api/billing/orgs/${encodeURIComponent(orgId)}/checkout`,
      { body: { interval } },
    );
    return data;
  }

  /** Get the customer portal URL to manage/cancel the subscription (owner/admin). */
  async getBillingPortalUrl(orgId: string): Promise<{ url: string }> {
    const { data } = await this.request<{ url: string }>(
      "POST",
      `/api/billing/orgs/${encodeURIComponent(orgId)}/portal`,
    );
    return data;
  }

  /**
   * Every vault the caller belongs to with its plan/seats/role, plus any
   * subscription left behind by a deleted vault. One request rather than an
   * N+1 over {@link getOrgBilling}: the server also reconciles stale rows
   * against the provider while it is in there.
   */
  async getMyBilling(): Promise<MyBilling> {
    const { data } = await this.request<MyBilling>("GET", "/api/billing/mine");
    return data;
  }

  /**
   * Cancel a vault's subscription (owner only; admins use the portal).
   * `period_end` keeps the paid time and stops the next charge; `now` revokes
   * immediately — which is what a subscription from an already-deleted vault
   * wants, since there is no vault left to spend the rest of the period on.
   */
  async cancelSubscription(
    orgId: string,
    mode: "period_end" | "now",
  ): Promise<OrgBilling> {
    const { data } = await this.request<OrgBilling>(
      "POST",
      `/api/billing/orgs/${encodeURIComponent(orgId)}/cancel`,
      { body: { mode } },
    );
    return data;
  }

  /**
   * Move a live subscription from one vault to another the caller owns. The
   * source may be a deleted vault's tombstone, which is the whole point: it
   * turns "I deleted the wrong vault" into a recoverable mistake instead of a
   * refund request. Un-cancels at the provider when the source was set to
   * cancel at the period end.
   */
  async transferSubscription(
    sourceOrgId: string,
    targetOrgId: string,
  ): Promise<{ transferred: boolean; orgId: string; billing: OrgBilling }> {
    const { data } = await this.request<{
      transferred: boolean;
      orgId: string;
      billing: OrgBilling;
    }>("POST", `/api/billing/orgs/${encodeURIComponent(sourceOrgId)}/transfer`, {
      body: { targetOrgId },
    });
    return data;
  }

  // ---- Registry -----------------------------------------------------------

  async listVaults(): Promise<Vault[]> {
    const { data } = await this.request<{ vaults: Vault[] }>("GET", "/api/vaults");
    return data.vaults ?? [];
  }

  async createVault(input: { name: string; organizationId?: string }): Promise<Vault> {
    const { data } = await this.request<Vault>("POST", "/api/vaults", { body: input });
    return data;
  }

  /** Flip a vault-level latch (today: `rootFrozen`). Owner/admin only. */
  async updateVaultSettings(
    vaultId: string,
    input: { rootFrozen: boolean },
  ): Promise<{ id: string; name: string; rootFrozen: boolean }> {
    const { data } = await this.request<{ id: string; name: string; rootFrozen: boolean }>(
      "PATCH",
      `/api/vaults/${encodeURIComponent(vaultId)}`,
      { body: input },
    );
    return data;
  }

  /**
   * The vault's whole structure for the Access panel - ids and paths only, not
   * ACL-filtered. Owner/admin only (403 otherwise).
   *
   * Separate from {@link listFolders}/{@link listNotes} on purpose: those feed
   * the reconciler and MUST stay filtered, or the client would materialise notes
   * it has no right to sync. This one exists so an item you have made Private is
   * still administrable - it has left your disk, and the panel used to draw its
   * list from your disk.
   */
  async listAccessTree(vaultId: string): Promise<AccessTreeResponse> {
    const { data } = await this.request<AccessTreeResponse>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/access-tree`,
    );
    return { folders: data.folders ?? [], notes: data.notes ?? [] };
  }

  async listFolders(vaultId: string): Promise<RegisteredFolder[]> {
    const { data } = await this.request<{ folders: RegisteredFolder[] }>("GET", "/api/folders", {
      query: { vaultId },
    });
    return data.folders ?? [];
  }

  /**
   * The registry pull's view of a vault's folders: the folders the server will
   * show us, plus the folder ids it says are **deleted**.
   *
   * Same `null`-vs-`[]` contract as {@link listNoteRegistry}: `tombstones: null`
   * means the server did not answer (an older server), and the reconciler must
   * never remove or suppress a folder on the strength of "I don't know".
   */
  async listFolderRegistry(
    vaultId: string,
  ): Promise<{ folders: RegisteredFolder[]; tombstones: string[] | null }> {
    const { data } = await this.request<{
      folders: RegisteredFolder[];
      tombstones?: string[];
    }>("GET", "/api/folders", { query: { vaultId } });
    return {
      folders: data.folders ?? [],
      tombstones: Array.isArray(data.tombstones) ? data.tombstones : null,
    };
  }

  async createFolder(input: {
    vaultId: string;
    name: string;
    path: string;
    parentId?: string | null;
  }): Promise<RegisteredFolder> {
    const { data } = await this.request<RegisteredFolder>("POST", "/api/folders", { body: input });
    return data;
  }

  /** Rename/move a folder (rewrites descendant paths server-side; id stays). */
  async updateFolder(
    id: string,
    input: { name?: string; path?: string; parentId?: string | null; color?: string | null },
  ): Promise<RegisteredFolder> {
    const { data } = await this.request<RegisteredFolder>(
      "PATCH",
      `/api/folders/${encodeURIComponent(id)}`,
      { body: input },
    );
    return data;
  }

  /** Delete a folder subtree (soft-deletes its notes). */
  async deleteFolder(id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/folders/${encodeURIComponent(id)}`);
  }

  /** Delete a folder only when it takes nothing with it; otherwise 409 `folder_not_empty` and nothing is deleted. */
  async deleteEmptyFolder(id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/folders/${encodeURIComponent(id)}`, { query: { ifEmpty: "1" } });
  }

  /**
   * Ask the server, per doc, whether the caller still has ANY access — the
   * second opinion the inbound reconciler needs before it deletes files.
   *
   * `GET /api/notes` and the vault channel's `ready.revoked` are the same
   * resolver read twice (`listReadableDocsInVault`), so they cannot corroborate
   * each other: one regression inside it produces both an empty listing and a
   * "these are revoked" announcement, which together are exactly the authority
   * needed to wipe a member's disk. This route answers through
   * `permissions/resolver.ts effectivePermission` instead — different SQL, a
   * different walk — so a disagreement is detectable, and a disagreement means
   * the file stays.
   *
   * Returns the subset that resolves to NO access. A throw means "no answer",
   * and the caller's rule for that is to remove nothing.
   */
  async accessCheck(vaultId: string, docIds: string[]): Promise<string[]> {
    const { data } = await this.request<{ none: string[] }>(
      "POST",
      `/api/vaults/${encodeURIComponent(vaultId)}/access-check`,
      { body: { docIds }, timeoutMs: ACCESS_CHECK_TIMEOUT_MS },
    );
    return data.none ?? [];
  }

  async listNotes(vaultId: string, opts: { flagHidden?: boolean } = {}): Promise<RegisteredNote[]> {
    const { data } = await this.request<{ notes: RegisteredNote[] }>("GET", "/api/notes", {
      query: opts.flagHidden ? { vaultId, flags: "hidden" } : { vaultId },
    });
    return data.notes ?? [];
  }

  /**
   * The registry pull's view of a vault: the notes the server will show us, plus
   * the doc_ids it says are **deleted**.
   *
   * `tombstones: null` means the server did not answer the question — an older
   * server, a proxy that dropped the field, a truncated body. It is NOT the same
   * as `[]` ("nothing is deleted"), and the reconciler must never infer a delete
   * from `null`, because the fallback for "I don't know" has to be "leave the
   * user's files alone".
   */
  async listNoteRegistry(
    vaultId: string,
  ): Promise<{ notes: RegisteredNote[]; tombstones: string[] | null }> {
    const { data } = await this.request<{ notes: RegisteredNote[]; tombstones?: string[] }>(
      "GET",
      "/api/notes",
      { query: { vaultId } },
    );
    return {
      notes: data.notes ?? [],
      tombstones: Array.isArray(data.tombstones) ? data.tombstones : null,
    };
  }

  async createNote(input: {
    vaultId: string;
    relPath: string;
    title?: string | null;
    folderId?: string | null;
    docId?: string;
  }): Promise<RegisteredNote> {
    const { data } = await this.request<RegisteredNote>("POST", "/api/notes", { body: input });
    return data;
  }

  /** Rename/move a note (rel_path/folder/title); doc_id is unchanged. */
  async updateNote(
    id: string,
    input: {
      relPath?: string;
      title?: string | null;
      folderId?: string | null;
      color?: string | null;
    },
  ): Promise<RegisteredNote> {
    const { data } = await this.request<RegisteredNote>(
      "PATCH",
      `/api/notes/${encodeURIComponent(id)}`,
      { body: input },
    );
    return data;
  }

  /** A copy of a note beside the original ("<name> copy"); the copy is a new note. */
  async duplicateNote(id: string): Promise<{ docId: string; vaultId: string; folderId: string | null; relPath: string }> {
    const { data } = await this.request<{ docId: string; vaultId: string; folderId: string | null; relPath: string }>(
      "POST",
      `/api/notes/${encodeURIComponent(id)}/duplicate`,
    );
    return data;
  }

  /** Give a page its own outline icon and colour; `icon: null` goes back to its type's icon. */
  async setNoteIcon(
    id: string,
    icon: string | null,
    color: string | null,
    opts: { editVerified?: boolean } = {},
  ): Promise<{ revision: string; changed: boolean }> {
    const { data } = await this.request<{ revision: string; changed: boolean }>(
      "PUT",
      `/api/notes/${encodeURIComponent(id)}/icon`,
      { body: opts.editVerified ? { icon, color, editVerified: true } : { icon, color } },
    );
    return data;
  }

  /** Soft-delete a note (keeps its doc_id row; drops it from the registry list). */
  async deleteNote(id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/notes/${encodeURIComponent(id)}`);
  }

  // ---- Versioning ---------------------------------------------------------

  /** A note's stored versions, newest first (no content). Needs `view`. */
  async listNoteVersions(docId: string): Promise<NoteVersion[]> {
    const { data } = await this.request<{ versions: NoteVersion[] }>(
      "GET",
      `/api/notes/${encodeURIComponent(docId)}/versions`,
    );
    return (data.versions ?? []).map(withParticipantAuthor);
  }

  /** One version *with* its markdown — the preview/revert payload. */
  async getNoteVersion(docId: string, versionId: number): Promise<NoteVersionDetail> {
    const { data } = await this.request<NoteVersionDetail>(
      "GET",
      `/api/notes/${encodeURIComponent(docId)}/versions/${encodeURIComponent(String(versionId))}`,
    );
    return withParticipantAuthor(data);
  }

  /**
   * Restore a version as a forward CRDT edit (never a backwards state merge, which
   * would resurrect deleted text). The server captures the pre-revert state first
   * unless the live text already matches the newest stored version — that's when
   * `preRevertVersionId` comes back null. Needs `edit`; a locked share 403s.
   */
  async revertNoteToVersion(
    docId: string,
    versionId: number,
  ): Promise<{ ok: true; preRevertVersionId: number | null }> {
    const { data } = await this.request<{ ok: true; preRevertVersionId: number | null }>(
      "POST",
      `/api/notes/${encodeURIComponent(docId)}/versions/${encodeURIComponent(String(versionId))}/revert`,
    );
    return data;
  }

  // ---- Comments ----------------------------------------------------------

  /** Every live comment thread on a note (any reader; 403 `no_access` otherwise). */
  async listComments(docId: string): Promise<NoteComments> {
    const { data } = await this.request<NoteComments>("GET", `/api/notes/${encodeURIComponent(docId)}/comments`);
    return data;
  }

  /** Open a thread on `anchor` (quote null = the whole page). */
  async createComment(
    docId: string,
    input: { anchor: CommentAnchor; body: string; mentions?: string[] },
  ): Promise<NoteComments & { threadId: string }> {
    const { data } = await this.request<NoteComments & { threadId: string }>(
      "POST",
      `/api/notes/${encodeURIComponent(docId)}/comments`,
      { body: input },
    );
    return data;
  }

  async replyComment(threadId: string, input: { body: string; mentions?: string[] }): Promise<NoteComments> {
    const { data } = await this.request<NoteComments>(
      "POST",
      `/api/comments/threads/${encodeURIComponent(threadId)}/replies`,
      { body: input },
    );
    return data;
  }

  /** Resolve (true) or reopen (false) a thread. */
  async resolveCommentThread(threadId: string, resolved: boolean): Promise<NoteComments> {
    const { data } = await this.request<NoteComments>(
      "POST",
      `/api/comments/threads/${encodeURIComponent(threadId)}/resolve`,
      { body: { resolved } },
    );
    return data;
  }

  async editComment(commentId: string, input: { body: string; mentions?: string[] }): Promise<NoteComments> {
    const { data } = await this.request<NoteComments>("PATCH", `/api/comments/${encodeURIComponent(commentId)}`, {
      body: input,
    });
    return data;
  }

  /** Delete a comment; deleting a thread's opening comment deletes the thread. */
  async deleteComment(commentId: string): Promise<NoteComments & { threadDeleted: boolean }> {
    const { data } = await this.request<NoteComments & { threadDeleted: boolean }>(
      "DELETE",
      `/api/comments/${encodeURIComponent(commentId)}`,
    );
    return data;
  }

  // ---- Approvals ---------------------------------------------------------

  /**
   * A note's approval status for the Properties panel's Approval card. Needs
   * read access (403 otherwise). `content: true` also returns the approved
   * markdown, for the read-only "View approved" overlay.
   */
  async getNoteApproval(
    docId: string,
    opts: { content?: boolean } = {},
  ): Promise<NoteApprovalStatus> {
    const { data } = await this.request<NoteApprovalStatus>(
      "GET",
      `/api/notes/${encodeURIComponent(docId)}/approval`,
      { query: { content: opts.content ? "1" : undefined } },
    );
    return data;
  }

  /** The org's knowledge bases this caller can see, with whether they write drafts in each. */
  async listKnowledgeBases(orgId: string): Promise<KnowledgeBaseRow[]> {
    const { data } = await this.request<{ knowledgeBases: KnowledgeBaseRow[] }>(
      "GET",
      `/api/orgs/${encodeURIComponent(orgId)}/knowledge-bases`,
    );
    return data.knowledgeBases;
  }

  /** Set up the space's knowledge base (owners/admins; idempotent). `groupId` null = the company's. */
  async setupKnowledgeBase(vaultId: string, groupId: string | null): Promise<{ folderId: string; path: string; created: boolean }> {
    const { data } = await this.request<{ folderId: string; path: string; created: boolean }>(
      "POST",
      `/api/vaults/${encodeURIComponent(vaultId)}/knowledge-base`,
      { body: groupId ? { groupId } : {} },
    );
    return data;
  }

  /** A knowledge base's folders and pages as this caller reads them (a reader gets published pages only). */
  async knowledgeBaseTree(vaultId: string, folderId: string): Promise<KnowledgeBaseTree> {
    const { data } = await this.request<KnowledgeBaseTree>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/knowledge-base/${encodeURIComponent(folderId)}/tree`,
    );
    return data;
  }

  /** A page's knowledge base state: published text, draft status, review request and what changed. */
  async noteKnowledgeBase(docId: string): Promise<NoteKnowledgeBase> {
    // The web holds a knowledge base page's editor until this answers, so it may not hang: a
    // timeout is an error, and the page then opens its editor as any other page would.
    const { data } = await this.request<NoteKnowledgeBase>("GET", `/api/notes/${encodeURIComponent(docId)}/kb`, {
      timeoutMs: 15_000,
    });
    return data;
  }

  /** Submit the draft for review, or send it back to Draft (the requester or a reviewer). */
  async knowledgeBaseReview(
    docId: string,
    action: "submit" | "send_back",
    message?: string,
  ): Promise<{ state: "in_review" | "draft"; revision: string | null }> {
    const { data } = await this.request<{ state: "in_review" | "draft"; revision: string | null }>(
      "POST",
      `/api/notes/${encodeURIComponent(docId)}/kb/review`,
      { body: message ? { action, message } : { action } },
    );
    return data;
  }

  /**
   * Approve the note's live text, but only if it still hashes to
   * `expectedRevision` (sha256 hex of the UTF-8 markdown the reviewer is looking
   * at). A mismatch is a 409 {@link ApiError} whose body carries
   * `code: "revision_conflict"`; owner/admin only.
   */
  async approveNote(docId: string, expectedRevision: string): Promise<NoteApprovalReceipt> {
    const { data } = await this.request<NoteApprovalReceipt>(
      "POST",
      `/api/notes/${encodeURIComponent(docId)}/approvals`,
      { body: { expectedRevision } },
    );
    return data;
  }

  /**
   * How many bytes of CRDT the server holds for a note, and whether that puts it
   * over the sync cap. Needs `edit` — it is only actionable by someone who could
   * reset the doc. See `resetNoteHistory`.
   */
  async noteCrdtSize(
    docId: string,
  ): Promise<{ docId: string; bytes: number; capBytes: number; overCap: boolean }> {
    const { data } = await this.request<{
      docId: string;
      bytes: number;
      capBytes: number;
      overCap: boolean;
    }>("GET", `/api/notes/${encodeURIComponent(docId)}/crdt-size`);
    return data;
  }

  /**
   * Discard a note's edit history server-side and re-seed it from `content`.
   *
   * The repair for a note whose Yjs state has grown past the server's cap: it is
   * refused on every connect, so it can never be edited back down through normal
   * means. DESTRUCTIVE — the text survives (you are supplying it), the history
   * does not. Callers must clear the LOCAL CRDT too, or the old state merges
   * straight back in; `SyncManager.resetNoteHistory` does both in the right
   * order.
   */
  async resetNoteHistory(
    docId: string,
    content: string,
  ): Promise<{ docId: string; bytesBefore: number; bytesAfter: number }> {
    const { data } = await this.request<{
      docId: string;
      bytesBefore: number;
      bytesAfter: number;
    }>("POST", `/api/notes/${encodeURIComponent(docId)}/reset-crdt`, {
      body: { content },
    });
    return data;
  }

  /** A note collection's checkpoints, newest first (any vault member). */
  async listCheckpoints(vaultId: string): Promise<VaultCheckpoint[]> {
    const { data } = await this.request<{ checkpoints: VaultCheckpoint[] }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/checkpoints`,
    );
    return data.checkpoints ?? [];
  }

  /** Take a manual checkpoint (owner/admin). Throws ApiError(409) while another
   *  checkpoint/revert holds the vault's lock. */
  async createCheckpoint(vaultId: string, label?: string): Promise<VaultCheckpoint> {
    const { data } = await this.request<VaultCheckpoint>(
      "POST",
      `/api/vaults/${encodeURIComponent(vaultId)}/checkpoints`,
      { body: label ? { label } : {} },
    );
    return data;
  }

  async deleteCheckpoint(vaultId: string, checkpointId: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/vaults/${encodeURIComponent(vaultId)}/checkpoints/${encodeURIComponent(checkpointId)}`,
    );
  }

  /** Revert the whole vault to a checkpoint (**owner only**; admins 403).
   *  Synchronous and convergent — re-running it lands in the same place. */
  async revertToCheckpoint(vaultId: string, checkpointId: string): Promise<VaultRevertResult> {
    const { data } = await this.request<VaultRevertResult>(
      "POST",
      `/api/vaults/${encodeURIComponent(vaultId)}/checkpoints/${encodeURIComponent(checkpointId)}/revert`,
    );
    return data;
  }

  // ---- Shares -------------------------------------------------------------

  async listShares(
    resourceType: "folder" | "file" | "vault",
    resourceId: string,
  ): Promise<Share[]> {
    const { data } = await this.request<{ shares: Share[] }>("GET", "/api/shares", {
      query: { resourceType, resourceId },
    });
    return data.shares ?? [];
  }

  /** Vault-level shares (the Open/Read-only posture: an org-wide grant on the
   *  vault). resourceId is the organization id. */
  async listVaultShares(orgId: string): Promise<Share[]> {
    return this.listShares("vault", orgId);
  }

  async createShare(input: {
    resourceType: "folder" | "file" | "vault";
    resourceId: string;
    /** Required for user shares; ignored for org-wide grants/locks. */
    principalId?: string;
    principalType?: "user" | "org" | "group";
    permission: Permission | "locked" | "denied";
  }): Promise<Share> {
    const { data } = await this.request<Share>("POST", "/api/shares", { body: input });
    return data;
  }

  async revokeShare(shareId: string): Promise<void> {
    await this.request<unknown>("DELETE", `/api/shares/${encodeURIComponent(shareId)}`);
  }

  /**
   * The vault's team access in one shot: the vault-wide mode plus every
   * per-item org row underneath it. Owner/admin only.
   */
  async getTeamAccess(orgId: string): Promise<TeamAccess> {
    const { data } = await this.request<TeamAccess>(
      "GET",
      `/api/orgs/${encodeURIComponent(orgId)}/team-access`,
    );
    return {
      mode: data.mode ?? "private",
      grantId: data.grantId ?? null,
      overrides: data.overrides ?? [],
      groupOverrides: data.groupOverrides ?? [],
    };
  }

  /**
   * Set the mode for the WHOLE vault — every folder and note.
   *
   * The server does this transactionally: it deletes every per-item org row
   * first, then writes the new vault row. That is the point of the endpoint.
   * Doing it client-side as revoke-then-create left the per-item rows standing,
   * so "set the entire vault to Shared" quietly skipped everything a folder had
   * overridden. Per-user rows are untouched: people shared with by name keep
   * their access.
   */
  async setTeamAccess(
    orgId: string,
    mode: TeamAccessMode,
    opts: { clearGroupGrants?: boolean } = {},
  ): Promise<TeamAccessResult> {
    const { data } = await this.request<TeamAccessResult>(
      "PUT",
      `/api/orgs/${encodeURIComponent(orgId)}/team-access`,
      { body: opts.clearGroupGrants ? { mode, clearGroupGrants: true } : { mode } },
    );
    return {
      mode: data.mode ?? mode,
      cleared: data.cleared ?? 0,
      disconnectedDocs: data.disconnectedDocs ?? 0,
      postureChanged: data.postureChanged ?? true,
    };
  }

  /** Resolve every member's effective access to a resource (the "who can access"
   *  view). Same manage-gate as {@link listShares}. */
  async resolveAccess(
    resourceType: "folder" | "file",
    resourceId: string,
  ): Promise<AccessResolution> {
    const { data } = await this.request<AccessResolution>("GET", "/api/resolve-access", {
      query: { resourceType, resourceId },
    });
    return { members: data.members ?? [] };
  }

  /** Who can open one note, with the grants behind it, for the web Share
   *  popover. Same manage-gate as {@link resolveAccess} (403 otherwise). */
  async noteSharing(docId: string): Promise<NoteSharing> {
    const { data } = await this.request<NoteSharing>("GET", "/api/resolve-access", {
      query: { resourceType: "file", resourceId: docId },
    });
    return {
      members: data.members ?? [],
      grants: data.grants ?? [],
      itemPrivate: data.itemPrivate ?? false,
      summary: data.summary ?? { groups: [], others: 0 },
      ownerStewardOf: data.ownerStewardOf ?? [],
      managed: data.managed ?? null,
      groups: data.groups ?? [],
      createdBy: data.createdBy ?? null,
      viewer: data.viewer ?? { userId: "", stewardCap: null, isAdmin: false },
    };
  }

  /** All locks in a vault (readable by any vault member — drives lock badges). */
  /**
   * Every access OVERLAY row in a note collection: `locked` (the read-only cap)
   * and `denied` (Private). One request because both are read for the same
   * reason — badging the tree and resolving what an item inherits — and both
   * need the whole vault's set, which a per-resource read can't give.
   */
  async listVaultLocks(vaultId: string): Promise<Share[]> {
    const { data } = await this.request<{ locks: Share[] }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/locks`,
    );
    return data.locks ?? [];
  }

  // ---- Sync token ---------------------------------------------------------

  /** Mint a per-doc sync JWT. Throws ApiError(403) when the user has no access. */
  async syncToken(docId: string): Promise<SyncTokenResponse> {
    const { data } = await this.request<SyncTokenResponse>("POST", "/api/sync-token", {
      body: { docId },
    });
    return data;
  }

  /** Mint a vault-scoped token for the background replication channel (spec 05).
   *  Throws ApiError(403) when the user isn't a member of the vault. */
  async vaultSyncToken(vaultId: string): Promise<VaultSyncTokenResponse> {
    const { data } = await this.request<VaultSyncTokenResponse>(
      "POST",
      "/api/vault-sync-token",
      { body: { vaultId } },
    );
    return data;
  }

  // ---- Attachment blobs (Phase 3 blob store, spec 02 §2/§5A) --------------

  /** Common headers (Origin + bearer) shared by the binary blob endpoints. */
  private baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    try {
      headers.Origin = new URL(this.baseUrl).origin;
    } catch {
      /* leave unset */
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  /**
   * The rows of a related-records view (S2b): the notes `docId` points at
   * through `relation`, only those this session may read (server-filtered;
   * an unreadable one is absent, never a locked row).
   */
  async relatedRecords(
    vaultId: string,
    docId: string,
    query: { relation: string; columns: string[] },
  ): Promise<RelatedRecord[]> {
    const { data } = await this.request<{ items: RelatedRecord[] }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/notes/${encodeURIComponent(docId)}/related`,
      { query: { relation: query.relation, columns: query.columns.join(",") || undefined } },
    );
    return data.items ?? [];
  }

  /** List attachment metadata for a vault. */
  async listVaultBlobs(vaultId: string): Promise<BlobMeta[]> {
    const { data } = await this.request<{ blobs: BlobMeta[] }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/blobs`,
    );
    return data.blobs ?? [];
  }

  /** Upload raw bytes as a vault attachment; server dedupes by sha256. */
  /**
   * Have the server fetch a web image (`POST /api/vaults/:id/blobs/import-url`)
   * and store it like an upload. The server refuses private addresses,
   * non-images and anything over its cap; errors carry the server's `code`.
   */
  async importBlobFromUrl(input: { vaultId: string; url: string }): Promise<BlobMeta> {
    const headers = this.baseHeaders();
    headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/vaults/${encodeURIComponent(input.vaultId)}/blobs/import-url`,
      { method: "POST", headers, body: JSON.stringify({ url: input.url }) },
    );
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    } catch {
      /* a non-JSON error page: fall back to the status */
    }
    if (!res.ok) {
      const msg = typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, parsed);
    }
    return parsed as unknown as BlobMeta;
  }

  async uploadBlob(input: {
    vaultId: string;
    relPath: string;
    bytes: Uint8Array;
    mime?: string;
    fileName?: string;
  }): Promise<BlobMeta> {
    const headers = this.baseHeaders();
    headers["Content-Type"] = input.mime ?? "application/octet-stream";
    headers["x-rel-path"] = input.relPath;
    if (input.fileName) headers["x-file-name"] = input.fileName;

    // Copy into a fresh ArrayBuffer so the fetch body is a clean BodyInit.
    const buf = input.bytes.slice().buffer;
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/vaults/${encodeURIComponent(input.vaultId)}/blobs`,
      { method: "POST", headers, body: buf },
    );
    const text = await res.text();
    const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (!res.ok) {
      const msg = typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, parsed);
    }
    return parsed as unknown as BlobMeta;
  }

  /** Download an attachment's bytes by blob id. */
  async downloadBlob(id: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/blobs/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: this.baseHeaders(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ApiError(res.status, text || `HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  /** `downloadBlob` plus the type the server sent, for drawing it from an object URL. */
  async downloadBlobFile(id: string): Promise<{ bytes: Uint8Array; type: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/blobs/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: this.baseHeaders(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ApiError(res.status, text || `HTTP ${res.status}`);
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    return { bytes: new Uint8Array(await res.arrayBuffer()), type };
  }

  // ---- Page and folder export (server `http/routes/export.ts`) ------------

  /** How many readable pages a folder export (or, with no folder, the vault) would hold. */
  async exportSummary(
    vaultId: string,
    folderId: string | null,
  ): Promise<{ name: string; folderId: string | null; pages: number; maxPages: number }> {
    const { data } = await this.request<{ name: string; folderId: string | null; pages: number; maxPages: number }>(
      "GET",
      `/api/vaults/${encodeURIComponent(vaultId)}/export/summary`,
      { query: { folderId: folderId ?? undefined } },
    );
    return data;
  }

  /**
   * Fetch an export (`path` from `web/exportModel.ts exportPath`) as bytes plus
   * the server's `Content-Disposition`, for the caller to hand to the browser.
   */
  async downloadExport(path: string): Promise<{ data: Blob; disposition: string | null }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method: "GET", headers: this.baseHeaders() });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ApiError(res.status, text || `HTTP ${res.status}`);
    }
    return { data: await res.blob(), disposition: res.headers.get("content-disposition") };
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Normalize snake/camel doc-id/vault-id fields the server may return. */
export function noteDocId(n: RegisteredNote): string {
  return n.docId ?? n.doc_id ?? n.id;
}
export function noteVaultId(n: RegisteredNote): string | undefined {
  return n.vaultId ?? n.vault_id;
}
export function noteRelPath(n: RegisteredNote): string | undefined {
  return n.relPath ?? n.rel_path;
}
/** Who created the note, or null when the server didn't say. */
export function noteCreatedBy(n: RegisteredNote): string | null {
  return n.createdBy ?? n.created_by ?? null;
}
/**
 * The note's last-edit stamp, or null when it has never been edited (or the
 * server predates versioning). Null is the honest answer — a row with no
 * `last_edited_at` must show no "edited by" tag rather than a bare avatar.
 */
export function noteLastEdited(n: RegisteredNote): NoteLastEdited | null {
  const at = n.lastEditedAt ?? n.last_edited_at ?? null;
  if (!at) return null;
  return {
    userId: n.lastEditedBy ?? n.last_edited_by ?? null,
    participantId: n.lastEditedParticipant ?? n.last_edited_participant ?? null,
    // The participant's name wins: an agent's edit carries its MINTER's user id,
    // so the user name alone would credit the human for the agent's work.
    name:
      n.lastEditedParticipantName ??
      n.last_edited_participant_name ??
      n.lastEditedByName ??
      n.last_edited_by_name ??
      null,
    at,
  };
}
export function vaultOrgId(v: Vault): string | undefined {
  return v.organizationId ?? v.organization_id;
}
/** Whether this vault's root is closed to new folders/notes. */
export function vaultRootFrozen(v: Vault): boolean {
  return (v.rootFrozen ?? v.root_frozen) === true;
}
export function sharePrincipalId(s: Share): string {
  return s.principalId ?? s.principal_id ?? "";
}
export function sharePrincipalType(s: Share): "user" | "org" {
  return s.principalType ?? s.principal_type ?? "user";
}
export function shareResourceType(s: Share): "folder" | "file" | "vault" {
  return s.resourceType ?? s.resource_type ?? "file";
}
export function shareResourceId(s: Share): string {
  return s.resourceId ?? s.resource_id ?? "";
}
