// Wire shapes of the owner/admin egress routes (`server/src/http/routes/egress.ts`):
// the egress allowlist, its audit and service identities with their tokens.

/** `GET/PUT /api/orgs/:orgId/egress-allowlist`: names only, default deny. */
export interface EgressAllowlist {
  models: string[];
  tools: string[];
}

export type EgressAuditAction = "public_link" | "export" | "share" | "read" | "write" | "move";

/** One `egress_audit` row (`GET …/egress-audit`), newest first. */
export interface EgressAuditEntry {
  id: string;
  at: string;
  actorKind: "user" | "service" | "agent_token" | "user_token" | "oauth";
  /** A user id, a service identity id, or (agent tokens) a participant id. */
  actorId: string;
  tokenId: string | null;
  participantId: string | null;
  action: EgressAuditAction;
  /** `public_link`, `export`, `share:<type>:<id>`, `model:<name>`, `tool:<name>`, `folder:<id>` or `root`. */
  destination: string;
  docIds: string[];
  managedFolderIds: string[];
  outcome: "allowed" | "refused";
  reason: string | null;
  tool: string | null;
}

/** An org-level agent principal (`GET …/service-identities`). */
export interface ServiceIdentity {
  id: string;
  organizationId: string;
  participantId: string;
  name: string;
  maxPermission: "view" | "edit";
  groupId: string | null;
  folderIds: string[];
  createdAt: string;
  revokedAt: string | null;
}

/** A `svc_` token's metadata. The plaintext is only ever in {@link MintedServiceToken}. */
export interface ServiceToken {
  id: string;
  identityId: string;
  name: string;
  tokenPrefix: string;
  model: string;
  tool: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  revokedAt: string | null;
}

/** The answer to minting: the one and only time the plaintext is sent. */
export interface MintedServiceToken extends ServiceToken {
  token: string;
}

/** The answer to minting a SCIM token: plaintext once, prefix kept. */
export interface MintedScimToken {
  id: string;
  name: string;
  token: string;
  tokenPrefix: string;
}

/** An Access grant on a service identity's agent participant (`GET …/service-identities/:id/grants`). */
export interface AgentGrantInfo {
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  permission: "view" | "edit";
  /** A folder or note's vault path, the vault's name; null when the target is gone or private. */
  name: string | null;
  /** Set when the target sits inside another person's My notes: the server withholds its name. */
  private?: true;
}
