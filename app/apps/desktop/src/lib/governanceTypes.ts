import type { TypeRule } from "./verificationTypes";

// Freshness governance (server `governance/policy.ts`, migration 035). An
// owner/admin's policy decides which notes enter the Needs review feed.

export type GovernanceReviewer = { kind: "owner" } | { kind: "admins" } | { kind: "group"; groupId: string };
export type AiStaleMode = "normal" | "approved_text_flag" | "hidden";
export type FeedRecipient = "note_owner" | "admins";

export interface ReviewRule {
  /** null on the vault default: no periodic review; on a folder: the subtree is exempt. */
  reviewIntervalDays: number | null;
  reviewer: GovernanceReviewer;
}

export interface GovernancePolicy {
  default: ReviewRule;
  folders: (ReviewRule & { folderId: string })[];
  stale: {
    afterNoEditDays: number | null;
    approvalDriftDays: number | null;
    reviewDueCounts: boolean;
    flagUnapprovedInManagedAfterDays: number | null;
  };
  feedRecipients: FeedRecipient[];
  aiStaleMode: AiStaleMode;
  /** Verification rules by note type. GET always sends them; a PUT without them keeps the stored ones. */
  types?: TypeRule[];
}

export interface StoredGovernance {
  configured: boolean;
  policy: GovernancePolicy;
  updatedBy: string | null;
  updatedAt: string | null;
  /** Present on a PUT's answer: the sweep it ran. */
  sweep?: { evaluated: number; counts: Record<"fresh" | "due" | "overdue" | "stale" | "unapproved", number> & { in_review?: number } };
}

export interface ManagedFolder {
  folderId: string;
  vaultId: string;
  path: string;
  /** The department (or group) that owns the space; sharing outside it is refused for non-admins. */
  ownerGroupId?: string | null;
  /** `null` = every model on the vault's egress allowlist; a list only narrows it. */
  allowedModels?: string[] | null;
  /** `null` = every tool on the vault's egress allowlist; a list only narrows it. */
  allowedTools?: string[] | null;
  createdAt?: string;
}
