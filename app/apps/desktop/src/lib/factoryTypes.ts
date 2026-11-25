// Wire shapes of the server's factory routes (`app/apps/server/src/http/routes/factories.ts`,
// `factory/store.ts requestView / requestTrace`) that the web factory review reads.

export type FactoryRequestStatus =
  | "queued"
  | "running"
  | "draft_ready"
  | "approved"
  | "rejected"
  | "failed"
  | "cancelled";

export interface FactoryInfo {
  id: string;
  organizationId: string;
  vaultId: string;
  name: string;
  ownerUserId: string;
  status: "active" | "paused";
  outputFolderId: string;
  pinnedVersion: number | null;
  createdAt: string | null;
  canSubmit: boolean;
  canReview: boolean;
  canManage: boolean;
  canEditRecipe: boolean;
}

export interface FactoryAttempt {
  attemptNumber: number;
  recipeVersion: number;
  status: string; // running | succeeded | failed | abandoned | paused
  step: string; // claimed | sources_read | draft_written
  skippedSources: number;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface FactoryRequest {
  id: string;
  factoryId: string;
  status: FactoryRequestStatus;
  submittedBy: string | null;
  submittedVia: "ui" | "mcp" | "api" | "trigger";
  inputs: Record<string, string>;
  inputsRedacted: boolean;
  recipeVersion: number | null;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  attempts?: FactoryAttempt[];
}

export interface FactorySource {
  docId: string;
  revision: string;
  approvalStatus: "approved" | "draft" | "none" | string;
  approvedRevision: string | null;
  usedText: "approved" | "live" | string;
  restricted: boolean;
  title?: string;
  relPath?: string;
}

export interface FactoryTrace {
  request: FactoryRequest;
  attempts: (FactoryAttempt & { sources: FactorySource[] })[];
  sources: FactorySource[];
  draft: {
    id: string;
    attemptNumber: number | null;
    recipeVersion: number;
    revision: string;
    content: string | null;
    restricted: boolean;
    createdAt: string | null;
  } | null;
  review: { decision: "approve" | "reject"; reviewerId: string; reason: string | null; createdAt: string | null } | null;
  receipt: { noteId: string; vaultId: string; relPath: string; status: string; bodyWritten: boolean; publishedAt: string | null } | null;
}
