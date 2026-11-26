// Read-only vault lookups the Claude (API key) backend may call mid-answer, so
// Ask can find things across the whole vault instead of only the open note and
// the few related notes it was handed. Every tool answers from this device's
// own index and files through the same typed Rust commands the UI uses; none
// of them writes anything. Edits still only ever arrive as `propose_edit`
// suggestions the person reviews.
//
// Results are model input, so each one is capped and returned as compact JSON.
// Paths are vault-relative, the same strings the person sees in the sidebar.

import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages";

/** How many lookup rounds one answer may take before it must reply. */
export const MAX_TOOL_ROUNDS = 8;
/** A note read through `read_note` is capped like a related note is. */
export const TOOL_NOTE_CHAR_CAP = 20_000;
/** Any single tool result, whatever it is. */
export const TOOL_RESULT_CHAR_CAP = 24_000;
const LIST_CAP = 40;

export const VAULT_TOOL_NAMES = ["search_notes", "read_note", "list_backlinks", "find_tasks", "recent_notes", "list_tags"] as const;
export type VaultToolName = (typeof VAULT_TOOL_NAMES)[number];

export function isVaultTool(name: string): name is VaultToolName {
  return (VAULT_TOOL_NAMES as readonly string[]).includes(name);
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const,
  additionalProperties: false,
  required,
  properties,
});

export const VAULT_TOOLS: BetaToolUnion[] = [
  {
    name: "search_notes",
    description: "Full-text search across every note in the workspace. Returns matching notes with a short snippet. Use one or two distinctive words; every word must match.",
    input_schema: obj({ query: { type: "string" } }, ["query"]),
  },
  {
    name: "read_note",
    description: "Read a note's full markdown by its workspace-relative path (as returned by the other tools) or by its title.",
    input_schema: obj({ path: { type: "string", description: "Workspace-relative path like 'Projects/Launch.md', or a note title." } }, ["path"]),
  },
  {
    name: "list_backlinks",
    description: "List the notes that link to a note, by path or title.",
    input_schema: obj({ path: { type: "string" } }, ["path"]),
  },
  {
    name: "find_tasks",
    description: "Find checklist tasks across the workspace. All filters are optional. Dates are YYYY-MM-DD.",
    input_schema: obj({
      status: { type: "string", enum: ["open", "done", "any"], description: "Defaults to open." },
      due_before: { type: "string" },
      due_after: { type: "string" },
      text: { type: "string", description: "Text the task must contain." },
      tag: { type: "string", description: "A tag without the #." },
      folder: { type: "string", description: "Only tasks in notes under this folder." },
    }),
  },
  {
    name: "recent_notes",
    description: "The most recently changed notes in the workspace, newest first.",
    input_schema: obj({ limit: { type: "integer", description: "1 to 40, defaults to 15." } }),
  },
  {
    name: "list_tags",
    description: "Every #tag in the workspace with how many notes use it.",
    input_schema: obj({}),
  },
];

export const VAULT_TOOLS_PROMPT = `You can look things up across the whole workspace with these read-only tools: search_notes, read_note, list_backlinks, find_tasks, recent_notes and list_tags. Use them whenever the notes you were given don't answer the question, and keep going until you have what you need, but don't look up what you already have. Cite what you found as [[Note name]] wikilinks.`;

/** The vault reads the tools need. Injected so tests run without Tauri. */
export interface VaultToolHost {
  search: (query: string) => Promise<{ path: string; title: string; snippet: string }[]>;
  /** Path or title → the note's path and id, or null. */
  resolve: (pathOrTitle: string) => Promise<{ id: string; path: string } | null>;
  read: (path: string) => Promise<string>;
  backlinks: (noteId: string) => Promise<{ path: string; title: string }[]>;
  tasks: (q: {
    statuses: string[];
    dueBefore: string | null;
    dueAfter: string | null;
    textContains: string | null;
    tag: string | null;
    pathPrefix: string | null;
  }) => Promise<{ path: string; text: string; status: string; due: string | null }[]>;
  recent: (limit: number) => Promise<{ path: string; title: string; mtime: number }[]>;
  tags: () => Promise<{ name: string; count: number }[]>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = (v: unknown) => {
  const s = str(v);
  return s && DATE.test(s) ? s : null;
};

function capped(value: unknown): string {
  const json = JSON.stringify(value);
  return json.length <= TOOL_RESULT_CHAR_CAP ? json : `${json.slice(0, TOOL_RESULT_CHAR_CAP)} …(truncated)`;
}

/** Strip a strip-able `[[ ]]` and resolve to a path, or say it wasn't found. */
async function resolveNote(host: VaultToolHost, raw: unknown) {
  const name = str(raw)?.replace(/^\[\[|\]\]$/g, "") ?? null;
  if (!name) return null;
  return host.resolve(name);
}

/**
 * Run one lookup. Never throws: a failure is reported to the model as an
 * `error` so it can try something else, and `isError` marks it for the API.
 */
export async function runVaultTool(
  host: VaultToolHost,
  name: string,
  input: unknown,
): Promise<{ content: string; isError: boolean; summary: string }> {
  const args = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const fail = (message: string, summary: string) => ({ content: capped({ error: message }), isError: true, summary });
  try {
    switch (name) {
      case "search_notes": {
        const query = str(args.query);
        if (!query) return fail("query is required", "searched");
        const hits = (await host.search(query)).slice(0, LIST_CAP);
        return { content: capped(hits.map((h) => ({ path: h.path, title: h.title, snippet: h.snippet.replace(/<\/?mark>/g, "") }))), isError: false, summary: `searched "${query}"` };
      }
      case "read_note": {
        const hit = await resolveNote(host, args.path);
        if (!hit) return fail("No note with that path or title.", "looked for a note");
        const text = await host.read(hit.path);
        const body = text.length <= TOOL_NOTE_CHAR_CAP ? text : `${text.slice(0, TOOL_NOTE_CHAR_CAP)}\n[... truncated, ${text.length - TOOL_NOTE_CHAR_CAP} more characters]`;
        return { content: capped({ path: hit.path, text: body }), isError: false, summary: `read ${hit.path}` };
      }
      case "list_backlinks": {
        const hit = await resolveNote(host, args.path);
        if (!hit) return fail("No note with that path or title.", "looked for a note");
        const links = (await host.backlinks(hit.id)).slice(0, LIST_CAP);
        return { content: capped({ path: hit.path, backlinks: links.map((l) => ({ path: l.path, title: l.title })) }), isError: false, summary: `checked links to ${hit.path}` };
      }
      case "find_tasks": {
        const status = str(args.status) ?? "open";
        const statuses = status === "any" ? [] : status === "done" ? ["done"] : ["todo", "in-progress"];
        const rows = await host.tasks({
          statuses,
          dueBefore: date(args.due_before),
          dueAfter: date(args.due_after),
          textContains: str(args.text),
          tag: str(args.tag)?.replace(/^#/, "") ?? null,
          pathPrefix: str(args.folder),
        });
        return { content: capped(rows.slice(0, LIST_CAP * 2).map((t) => ({ path: t.path, task: t.text, status: t.status, due: t.due }))), isError: false, summary: "looked up tasks" };
      }
      case "recent_notes": {
        const n = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 15;
        const rows = await host.recent(Math.min(LIST_CAP, Math.max(1, n)));
        return {
          content: capped(rows.map((r) => ({ path: r.path, title: r.title, modified: new Date(r.mtime * 1000).toISOString().slice(0, 10) }))),
          isError: false,
          summary: "checked recent notes",
        };
      }
      case "list_tags": {
        const tags = (await host.tags()).slice(0, LIST_CAP * 3);
        return { content: capped(tags), isError: false, summary: "listed tags" };
      }
      default:
        return fail(`Unknown tool ${name}.`, "tried an unknown tool");
    }
  } catch {
    return fail("That lookup failed.", "a lookup failed");
  }
}
