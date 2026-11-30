// Verification rules (server `governance/verification.ts`, migration 043): how
// a page stays accurate, set per note type (in the governance policy) or per
// page (`GET/PUT /api/notes/:docId/verification`).

export type VerificationMode = "recurring" | "approval" | "off";
export type Verifier = { kind: "user"; id: string } | { kind: "group"; id: string };
/** A verifier as the server names it back: a person's name/email, a group's name and size. */
export type NamedVerifier = Verifier & { name: string | null; detail: string | null };

export interface VerificationRule {
  mode: VerificationMode;
  reviewIntervalDays: number | null;
  verifiers: Verifier[];
}

/** One "By note type" row; `type` is stored trimmed and lowercased. */
export interface TypeRule extends VerificationRule {
  type: string;
}

export type RuleSource = "page" | "type" | "folder" | "vault";

export interface NoteLifecycle {
  state: "in_review" | "obsolete";
  revision: string | null;
  message: string | null;
  setBy: string | null;
  setAt: string;
  /** `edited_after_verified`: it went back to review because it was edited while verified. */
  origin?: "edited_after_verified" | null;
  /** The page's path before the rename that sent it (or kept it) in review; null for a text edit only. Newer servers. */
  renamedFrom?: string | null;
  /** When that rename was made (the review's own `setAt` is when it first opened). */
  renamedAt?: string | null;
}

/** `GET /api/notes/:docId/verification` (and the answer of its PUT and of a lifecycle POST). */
export interface NoteVerification {
  /** The org has a governance policy; without one no rule applies and nothing can be set. */
  governed: boolean;
  /**
   * The verified lock (server `governance/verified-lock.ts`): a verified page
   * outside My notes and every knowledge base opens read-only, and an edit
   * sends it back to `reviewer`. Absent from an older server.
   */
  locked?: boolean;
  /** Who reviews a change, in plain words ("Priya Nair", "the workspace admins"). */
  reviewer?: string | null;
  /** Renaming it now sends it back to `reviewer` (the page is locked and its space reviews renames). Newer servers. */
  renameNeedsReview?: boolean;
  /** The page's owner: its creator as the server knows them. */
  owner?: { userId: string; name: string } | null;
  /** Who last confirmed or approved it, while it is verified. */
  verifiedBy?: string | null;
  /** The caller has edit access to the page. */
  canEdit?: boolean;
  /** The sweep's verdict for this note; null before the first sweep. */
  effective: {
    source: RuleSource | null;
    mode: VerificationMode | null;
    reviewIntervalDays: number | null;
    verifiers: NamedVerifier[];
    /**
     * Who gets the review when no verifiers are named: `owner`, `admins`,
     * `group` (with the group's `name`, null once the group is gone, when the
     * review falls to admins) or `verifiers` (the named list above).
     */
    reviewer: { kind: string | null; groupId?: string | null; name?: string | null };
    state: string;
    reasons: string[];
    lastReviewedAt: string | null;
    reviewDueAt: string | null;
  } | null;
  pageRule:
    | (Omit<VerificationRule, "verifiers"> & {
        verifiers: NamedVerifier[];
        adminSet: boolean;
        updatedBy: string | null;
        updatedAt: string;
      })
    | null;
  /** The type rule the page follows without its own rule (for "Use type default"). */
  typeRule: (Omit<TypeRule, "verifiers"> & { verifiers: NamedVerifier[] }) | null;
  lifecycle: NoteLifecycle | null;
  canEditRule: boolean;
  /** Owners/admins only; they are also the only ones who may name a page's verifiers. */
  canTurnOff: boolean;
  canVerify: boolean;
  canApprove: boolean;
  canRetire: boolean;
}

export type LifecycleAction = "request_review" | "withdraw" | "obsolete" | "restore";

/** `GET|PUT /api/vaults/:vaultId/rename-review` (server `governance/rename-review.ts`): one space's choice. */
export interface RenameReviewView {
  space: { kind: "company" | "team"; groupId: string | null; name: string; vaultId: string };
  /** A rename of a verified page goes back to review (the default). */
  renamesNeedReview: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /** A team's space with no choice of its own follows the company space's. */
  inherited?: boolean;
  /** Workspace owners and admins; for a team's space also its space admins. */
  canManage: boolean;
}
