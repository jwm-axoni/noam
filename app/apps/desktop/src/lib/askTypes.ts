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
  /** The server's title. Never shown on a card: the UI names a note by its filename stem. */
  title: string;
  /** The note's vault path (newer servers), for the filename stem when the note is not in this tree. */
  relPath?: string;
  revision: string;
  approved: boolean;
}

export interface AskReply {
  answer: string;
  model: string;
  citations: AskCitation[];
  suggestions?: AskSuggestion[];
  suggestionsWithheld?: "managed_taint" | "open_note_served_approved_text";
  /** With `since: "last_read"`: what the change context was measured against (server `AskResult.changes`). */
  changes?: AskChanges;
}

export interface AskChanges {
  baseline: "last_read" | "previous_version" | "none" | "withheld";
  since: string | null;
  edits: number | null;
}

/** `POST /api/notes/:id/reads`: when the caller last read the note before this visit, and the edit sittings since. */
export interface NoteReadState {
  lastReadAt: string | null;
  edits: number | null;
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
