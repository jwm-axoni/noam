// Vault actions Ask can propose beyond editing the open note: create a note or
// a folder, move or rename a note or folder, and edit a note that is NOT open.
// Like every Ask change they are only proposals: nothing touches the vault
// until the person accepts one (or has switched on Auto-apply edits).
//
// Applying goes through the same paths a person's own action takes, so sync,
// the index and teammates see nothing unusual: creates and edits are file
// writes the watcher picks up as an external writer (the core bridge
// contract), a move is the store's own rename (which keeps the note's doc_id),
// and a closed note is only rewritten while its bytes still hash to what the
// model read, so a change made in the meantime is reported, never overwritten.

import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ProposalMode } from "./proposals";

export const ACTION_TOOL_NAMES = ["create_note", "create_folder", "move_path", "edit_note"] as const;
export type ActionToolName = (typeof ACTION_TOOL_NAMES)[number];

export function isActionTool(name: string): name is ActionToolName {
  return (ACTION_TOOL_NAMES as readonly string[]).includes(name);
}

export type AskActionInput =
  | { kind: "create_note"; title: string; folder: string; name: string; content: string }
  | { kind: "create_folder"; title: string; parent: string; name: string }
  | { kind: "move_path"; title: string; from: string; to: string }
  | { kind: "edit_note"; title: string; path: string; anchor: string; replacement: string; mode: ProposalMode };

export type AskAction = AskActionInput & {
  id: string;
  state: "pending" | "accepted" | "rejected";
  /** Set when an accept could not go through, in plain words. */
  error?: string;
};

const obj = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object" as const,
  additionalProperties: false,
  required,
  properties,
});
const title = { type: "string", description: "A short label for the change, e.g. 'Meeting notes for Friday'." };

export const ACTION_TOOLS: BetaToolUnion[] = [
  {
    name: "create_note",
    description: "Propose a new note. Nothing is created until the person accepts it.",
    strict: true,
    input_schema: obj(
      {
        title,
        folder: { type: "string", description: "Workspace-relative folder path, '' for the workspace root." },
        name: { type: "string", description: "The note's file name without .md." },
        content: { type: "string", description: "The note's markdown." },
      },
      ["title", "folder", "name", "content"],
    ),
  },
  {
    name: "create_folder",
    description: "Propose a new folder.",
    strict: true,
    input_schema: obj({ title, parent: { type: "string", description: "Workspace-relative parent folder, '' for the root." }, name: { type: "string" } }, ["title", "parent", "name"]),
  },
  {
    name: "move_path",
    description: "Propose moving or renaming a note (path ending in .md) or a folder. Links and history follow the note.",
    strict: true,
    input_schema: obj({ title, from: { type: "string", description: "Current workspace-relative path." }, to: { type: "string", description: "New workspace-relative path." } }, ["title", "from", "to"]),
  },
  {
    name: "edit_note",
    description:
      "Propose one edit to any note by path, including notes that are not open. Same rules as propose_edit: the anchor is copied exactly from the note (read it first) and occurs once; 'replace' swaps it, 'insert_after' adds text after it.",
    strict: true,
    input_schema: obj(
      {
        title,
        path: { type: "string" },
        anchor: { type: "string" },
        replacement: { type: "string" },
        mode: { type: "string", enum: ["replace", "insert_after"] },
      },
      ["title", "path", "anchor", "replacement", "mode"],
    ),
  },
];

export const ACTION_TOOLS_PROMPT = `In this turn you can also manage the workspace: create_note, create_folder, move_path (move or rename) and edit_note (edit any note, read it first). Each call is a proposal the person reviews; they may accept them all at once. Use paths exactly as the lookup tools return them, never invent a folder that doesn't exist unless you also propose creating it, and don't delete anything.`;

const text = (v: unknown) => (typeof v === "string" ? v : null);
/** A vault-relative path: no absolute paths, no `..`, no hidden segments. */
export function safeRelPath(raw: string | null, allowEmpty = false): string | null {
  if (raw == null) return null;
  const p = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!p) return allowEmpty ? "" : null;
  if (/^[a-zA-Z]:|\\/.test(p)) return null;
  if (p.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) return null;
  return p;
}
const safeName = (raw: string | null) => {
  const n = raw?.trim().replace(/\.md$/i, "") ?? "";
  return n && !/[\\/:]/.test(n) && !n.startsWith(".") ? n : null;
};

/** Validate one tool call. Untrusted input: refused, never coerced. */
export function parseActionInput(name: string, raw: unknown): AskActionInput | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const t = text(r.title)?.slice(0, 120);
  if (!t) return null;
  switch (name) {
    case "create_note": {
      const folder = safeRelPath(text(r.folder), true);
      const n = safeName(text(r.name));
      const content = text(r.content);
      return folder != null && n && content != null ? { kind: "create_note", title: t, folder, name: n, content } : null;
    }
    case "create_folder": {
      const parent = safeRelPath(text(r.parent), true);
      const n = safeName(text(r.name));
      return parent != null && n ? { kind: "create_folder", title: t, parent, name: n } : null;
    }
    case "move_path": {
      const from = safeRelPath(text(r.from));
      const to = safeRelPath(text(r.to));
      return from && to && from !== to ? { kind: "move_path", title: t, from, to } : null;
    }
    case "edit_note": {
      const path = safeRelPath(text(r.path));
      const anchor = text(r.anchor);
      const replacement = text(r.replacement);
      const mode = r.mode === "replace" || r.mode === "insert_after" ? r.mode : null;
      return path && /\.md$/i.test(path) && anchor && replacement != null && mode ? { kind: "edit_note", title: t, path, anchor, replacement, mode } : null;
    }
    default:
      return null;
  }
}

/** One line saying what the action does, for its row in the panel. */
export function describeAction(a: AskActionInput): { verb: string; target: string } {
  switch (a.kind) {
    case "create_note":
      return { verb: "New note", target: `${a.folder ? `${a.folder}/` : ""}${a.name}.md` };
    case "create_folder":
      return { verb: "New folder", target: `${a.parent ? `${a.parent}/` : ""}${a.name}` };
    case "move_path": {
      const sameDir = a.from.split("/").slice(0, -1).join("/") === a.to.split("/").slice(0, -1).join("/");
      return { verb: sameDir ? "Rename" : "Move", target: `${a.from} → ${a.to}` };
    }
    case "edit_note":
      return { verb: "Edit", target: a.path };
  }
}

/** The vault writes accepting an action needs. Injected so tests run without Tauri. */
export interface ActionHost {
  createNote: (folder: string, name: string) => Promise<string>;
  writeNote: (path: string, content: string) => Promise<void>;
  createFolder: (parent: string, name: string) => Promise<string>;
  move: (from: string, to: string) => Promise<boolean>;
  read: (path: string) => Promise<string>;
  sha256: (text: string) => Promise<string>;
  writeIfUnchanged: (path: string, expectedSha256: string, contents: string) => Promise<boolean>;
  /** Tree and titles caught up after a change. */
  refresh: () => Promise<void>;
}

/** Thrown by a host to refuse an action with a sentence the person sees as is. */
export class ActionRefusedError extends Error {}

/** Apply an anchored edit to text, or say why it can't be. */
export function applyAnchoredEdit(current: string, a: { anchor: string; replacement: string; mode: ProposalMode }): string | null {
  const at = current.indexOf(a.anchor);
  if (at < 0 || current.indexOf(a.anchor, at + 1) >= 0) return null;
  const end = at + a.anchor.length;
  return a.mode === "replace" ? current.slice(0, at) + a.replacement + current.slice(end) : current.slice(0, end) + a.replacement + current.slice(end);
}

/** Carry out an accepted action. Resolves null on success, or why it failed. */
export async function applyAction(host: ActionHost, a: AskActionInput): Promise<string | null> {
  try {
    switch (a.kind) {
      case "create_note": {
        const path = await host.createNote(a.folder, a.name);
        if (a.content) await host.writeNote(path, a.content);
        break;
      }
      case "create_folder":
        await host.createFolder(a.parent, a.name);
        break;
      case "move_path":
        if (!(await host.move(a.from, a.to))) return "The move didn't go through.";
        break;
      case "edit_note": {
        const current = await host.read(a.path);
        const next = applyAnchoredEdit(current, a);
        if (next == null) return "The text it targets isn't in that note any more (or appears more than once).";
        if (!(await host.writeIfUnchanged(a.path, await host.sha256(current), next))) return "That note changed in the meantime, so the edit was not applied.";
        break;
      }
    }
    await host.refresh().catch(() => {});
    return null;
  } catch (err) {
    if (err instanceof ActionRefusedError) return err.message;
    const msg = err instanceof Error ? err.message : String(err);
    return /exist|taken/i.test(msg) ? "Something with that name already exists." : "That couldn't be done in this workspace.";
  }
}
