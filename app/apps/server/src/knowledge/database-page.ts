/**
 * A database page: an ordinary note whose frontmatter says it is one, and
 * which the web draws as a list, a table or a board of OTHER pages. Its rows
 * are the pages of one type; the database holds no rows of its own, so every
 * row is a normal page with its own permissions, history and approval.
 *
 *   noam_kind: database
 *   noam_database_type: Project            which pages are its rows
 *   noam_database_view: table              list | table | board (how it opens)
 *   noam_database_columns: status, owner   the properties shown, in order
 *   noam_database_group: status            the property a board's lanes come from
 *   noam_database_sort: -due               name | updated | a property; "-" = Z to A
 *
 * The web's `databaseModel.ts` reads exactly these keys off the live text, so
 * what an agent writes here is what a person sees. A database only ever SHOWS
 * pages: which rows a viewer gets is the ordinary type list over the pages
 * that viewer can read. Nothing here grants anything.
 *
 * Pure: the text a new one starts with, and the minimal span edits that
 * change one (`frontmatter-set.ts planSetReserved`, so every other byte of the
 * note is kept and a frontmatter shape the planner does not model is refused).
 */

import type { TextOp } from "../mcp/doc-writer.js";
import { frontmatterText } from "./markdown.js";
import { planSetReserved, PROPERTY_KEY, serializePropertyValue } from "./frontmatter-set.js";

export const DATABASE_KIND = "database";
export const DATABASE_VIEWS = ["list", "table", "board"] as const;
export type DatabaseViewMode = (typeof DATABASE_VIEWS)[number];
export const DATABASE_TYPE_MAX = 40;
export const DATABASE_COLUMNS_MAX = 12;

/** The same names a set-up page type may have (`pagetypes/defs.ts`), so every type offered can be picked. */
const TYPE_OK = /^[\p{L}\p{N}][\p{L}\p{N} ._&+-]*$/u;

export class DatabaseInputError extends Error {
  constructor(
    readonly code: "invalid_type" | "invalid_view" | "invalid_columns" | "invalid_group" | "invalid_sort",
    message: string,
  ) {
    super(message);
  }
}

/** What a caller may set; a key left out is left as it is, `null` clears it (never the type or the view). */
export interface DatabaseChanges {
  type?: string;
  view?: DatabaseViewMode;
  columns?: string[] | null;
  group?: string | null;
  sort?: string | null;
}

function propertyKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return PROPERTY_KEY.test(key) && !/^noam_/.test(key) && key.toLowerCase() !== "type" && !key.includes(",") ? key : null;
}

/** Whatever a tool call sent, as valid changes. Throws {@link DatabaseInputError}. */
export function parseDatabaseChanges(raw: {
  type?: unknown;
  view?: unknown;
  columns?: unknown;
  group?: unknown;
  sort?: unknown;
}): DatabaseChanges {
  const out: DatabaseChanges = {};
  if (raw.type !== undefined) {
    const type = typeof raw.type === "string" ? raw.type.trim() : "";
    if (!type || type.length > DATABASE_TYPE_MAX || !TYPE_OK.test(type)) {
      throw new DatabaseInputError(
        "invalid_type",
        `type is the name of the page type whose pages are the rows (1 to ${DATABASE_TYPE_MAX} characters, starting with a letter or number)`,
      );
    }
    out.type = type;
  }
  if (raw.view !== undefined) {
    if (!(DATABASE_VIEWS as readonly unknown[]).includes(raw.view)) {
      throw new DatabaseInputError("invalid_view", `view is one of ${DATABASE_VIEWS.join(", ")}`);
    }
    out.view = raw.view as DatabaseViewMode;
  }
  if (raw.columns !== undefined) {
    if (raw.columns === null) out.columns = null;
    else {
      if (!Array.isArray(raw.columns) || raw.columns.length > DATABASE_COLUMNS_MAX) {
        throw new DatabaseInputError("invalid_columns", `columns is a list of at most ${DATABASE_COLUMNS_MAX} property names, or null`);
      }
      const keys: string[] = [];
      for (const c of raw.columns) {
        const key = propertyKey(c);
        if (!key) throw new DatabaseInputError("invalid_columns", "each column is a property name as the pages write it (not type, not noam_*)");
        if (!keys.some((k) => k.toLowerCase() === key.toLowerCase())) keys.push(key);
      }
      out.columns = keys;
    }
  }
  if (raw.group !== undefined) {
    if (raw.group === null) out.group = null;
    else {
      const key = propertyKey(raw.group);
      if (!key) throw new DatabaseInputError("invalid_group", "group is the property a board's lanes come from (for example status), or null");
      out.group = key;
    }
  }
  if (raw.sort !== undefined) {
    if (raw.sort === null) out.sort = null;
    else {
      const text = typeof raw.sort === "string" ? raw.sort.trim() : "";
      const desc = text.startsWith("-");
      const key = propertyKey(desc ? text.slice(1) : text);
      if (!key) {
        throw new DatabaseInputError("invalid_sort", 'sort is "name", "updated" or a property name, with a leading "-" for Z to A (for example "-due"), or null');
      }
      out.sort = `${desc ? "-" : ""}${/^(name|updated)$/i.test(key) ? key.toLowerCase() : key}`;
    }
  }
  return out;
}

/** True when this frontmatter window says the note is a database page. */
export function isDatabaseHead(head: string): boolean {
  return frontmatterText(head, "noam_kind") === DATABASE_KIND;
}

/** The text a new database page starts with: its settings, then its description. */
export function databaseText(input: DatabaseChanges & { type: string }, description = ""): string {
  const lines = [
    `noam_kind: ${DATABASE_KIND}`,
    // The bare number every reader of `noam_icon` expects.
    "noam_presentation_version: 1",
    "noam_icon: lucide:table",
    `noam_database_type: ${serializePropertyValue(input.type)}`,
    `noam_database_view: ${input.view ?? "table"}`,
    ...(input.columns && input.columns.length > 0 ? [`noam_database_columns: ${serializePropertyValue(input.columns.join(", "))}`] : []),
    ...(input.group ? [`noam_database_group: ${serializePropertyValue(input.group)}`] : []),
    ...(input.sort ? [`noam_database_sort: ${serializePropertyValue(input.sort)}`] : []),
  ];
  const body = description.trim();
  return `---\n${lines.join("\n")}\n---\n${body ? `${body}\n` : ""}`;
}

export function applyOps(text: string, ops: readonly TextOp[]): string {
  let out = text;
  for (const op of ops) out = out.slice(0, op.index) + op.insert + out.slice(op.index + op.deleteLength);
  return out;
}

/**
 * The ops that make these changes to a database page's settings (applied in
 * order, each against the text the ones before it left). `[]` when nothing
 * would change. The caller checks the note IS a database first.
 */
export function planUpdateDatabase(markdown: string, changes: DatabaseChanges): TextOp[] {
  const steps: [key: string, value: string | null][] = [];
  if (changes.type !== undefined) steps.push(["noam_database_type", changes.type]);
  if (changes.view !== undefined) steps.push(["noam_database_view", changes.view]);
  if (changes.columns !== undefined) {
    steps.push(["noam_database_columns", changes.columns && changes.columns.length > 0 ? changes.columns.join(", ") : null]);
  }
  if (changes.group !== undefined) steps.push(["noam_database_group", changes.group]);
  if (changes.sort !== undefined) steps.push(["noam_database_sort", changes.sort]);
  const ops: TextOp[] = [];
  let text = markdown;
  for (const [key, value] of steps) {
    const step = planSetReserved(text, key, value, value === null ? null : serializePropertyValue(value));
    ops.push(...step);
    text = applyOps(text, step);
  }
  return ops;
}

/** A database page's settings as a tool reports them, read off its frontmatter. */
export function readDatabaseSettings(markdown: string): {
  type: string | null;
  view: DatabaseViewMode;
  columns: string[] | null;
  group: string | null;
  sort: string | null;
} {
  const view = frontmatterText(markdown, "noam_database_view");
  const columns = frontmatterText(markdown, "noam_database_columns");
  return {
    type: frontmatterText(markdown, "noam_database_type"),
    view: (DATABASE_VIEWS as readonly string[]).includes(view ?? "") ? (view as DatabaseViewMode) : "table",
    columns: columns === null ? null : columns.split(",").map((c) => c.trim()).filter(Boolean),
    group: frontmatterText(markdown, "noam_database_group"),
    sort: frontmatterText(markdown, "noam_database_sort"),
  };
}
