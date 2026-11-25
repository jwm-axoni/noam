// The web Ask's wire types (`/api/orgs/:orgId/ask`, server `src/ask/service.ts`).

/** One exact edit, the server's `NoteEdit` (mcp/service.ts). */
export type AskEdit =
  | { type: "replace"; find: string; replace: string; all?: boolean }
  | { type: "insert_before"; anchor: string; text: string }
  | { type: "insert_after"; anchor: string; text: string }
  | { type: "delete"; find: string; all?: boolean };

export interface AskSuggestion {
  id: string;
  docId: string;
  revision: string;
  description: string;
  edit: AskEdit;
}

export interface AskCitation {
  docId: string;
  title: string;
  revision: string;
  approved: boolean;
}

export interface AskReply {
  answer: string;
  model: string;
  citations: AskCitation[];
  suggestions?: AskSuggestion[];
  suggestionsWithheld?: "managed_taint" | "open_note_served_approved_text";
}

export interface AskStatus {
  configured: boolean;
  model: string | null;
  allowed: boolean;
}

export interface AskHistoryTurn {
  role: "user" | "assistant";
  content: string;
}
