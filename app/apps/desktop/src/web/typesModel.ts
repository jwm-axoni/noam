// Page types (picked option B "A type is its set of properties", mockup +
// parity list in docs/design/types/): every decision the type window and the
// Types group make. Pure: the server stores a type, decides which pages count
// as it, and answers the two "N pages" lines.

import type { PageType, PageTypeProperty, TypeCount, TypePropertyKind } from "../lib/sidebarTypes";

export const TYPE_NAME_MAX = 40;
export const TYPE_PROPERTIES_MAX = 20;
export const PROPERTY_KEY_MAX = 40;

/** What a property can hold, in the order the window offers them. */
export const TYPE_KINDS: ReadonlyArray<{ value: TypePropertyKind; label: string }> = [
  { value: "text", label: "text" },
  { value: "number", label: "number" },
  { value: "date", label: "date" },
  { value: "checkbox", label: "checkbox" },
  { value: "tags", label: "tags" },
  { value: "people", label: "people" },
  { value: "pages", label: "pages" },
];

export interface TypeRow {
  /** Stable across edits, so a row keeps its focus while another is removed. */
  id: number;
  key: string;
  kind: TypePropertyKind;
  required: boolean;
}

export interface TypeDraft {
  name: string;
  rows: TypeRow[];
  nextId: number;
}

/** The key a type is stored under: its name trimmed and lowercased (the server's rule). */
export function typeKeyOf(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * The window's starting draft: a set-up type's own properties; a type pages
 * already say but nobody set up starts with its name and one empty row; a new
 * type starts with one empty row and no name.
 */
export function draftOfType(type: PageType | null, name = ""): TypeDraft {
  const props = type?.properties ?? [];
  const rows: TypeRow[] = props.map((p, i) => ({ id: i + 1, key: p.key, kind: p.kind, required: p.required }));
  if (rows.length === 0) rows.push({ id: 1, key: "", kind: "text", required: false });
  return { name: type?.name ?? name, rows, nextId: rows.length + 1 };
}

export function addRow(draft: TypeDraft): TypeDraft {
  if (draft.rows.length >= TYPE_PROPERTIES_MAX) return draft;
  return { ...draft, rows: [...draft.rows, { id: draft.nextId, key: "", kind: "text", required: false }], nextId: draft.nextId + 1 };
}

export function removeRow(draft: TypeDraft, id: number): TypeDraft {
  return { ...draft, rows: draft.rows.filter((r) => r.id !== id) };
}

export function changeRow(draft: TypeDraft, id: number, patch: Partial<Omit<TypeRow, "id">>): TypeDraft {
  return { ...draft, rows: draft.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) };
}

/** The properties as they are sent: names trimmed, rows nobody named left out. */
export function wireProperties(rows: readonly TypeRow[]): PageTypeProperty[] {
  return rows
    .map((r) => ({ key: r.key.trim(), kind: r.kind, required: r.required }))
    .filter((p) => p.key !== "");
}

const NAME_OK = /^[\p{L}\p{N}][\p{L}\p{N} _&+.-]*$/u;
const KEY_OK = /^[A-Za-z][A-Za-z0-9 _-]*$/;

/**
 * Why this name can't be used, or null. `taken` are the names of the types
 * already set up; a type being edited keeps its name, so it is not checked.
 */
export function typeNameProblem(typed: string, taken: readonly string[], editing: boolean): string | null {
  if (editing) return null;
  const name = typed.trim();
  if (name === "") return "Give the type a name.";
  // The stored key too: lowercasing can make a name longer.
  if (Array.from(name).length > TYPE_NAME_MAX || Array.from(typeKeyOf(name)).length > TYPE_NAME_MAX) return `A name can be ${TYPE_NAME_MAX} characters at most.`;
  if (!NAME_OK.test(name)) return "A name starts with a letter or number, and can use spaces and . _ & + -";
  const key = typeKeyOf(name);
  if (taken.some((t) => typeKeyOf(t) === key)) return "There is already a type with that name. Open it to change it.";
  return null;
}

/** Why these properties can't be saved, or null. The first problem only. */
export function propertiesProblem(rows: readonly TypeRow[]): string | null {
  const seen = new Set<string>();
  for (const p of wireProperties(rows)) {
    const lower = p.key.toLowerCase();
    if (lower === "type" || lower.startsWith("noam_")) return `"${p.key}" is a name Noam keeps for itself. Pick another.`;
    if (Array.from(p.key).length > PROPERTY_KEY_MAX) return `A property's name can be ${PROPERTY_KEY_MAX} characters at most.`;
    if (!KEY_OK.test(p.key)) return `"${p.key}" can't be a property's name. Start with a letter, then letters, numbers, spaces, - or _.`;
    if (seen.has(lower)) return `"${p.key}" is listed twice.`;
    seen.add(lower);
  }
  return null;
}

/** Save is on once the type has a name; its properties are checked on Save. */
export function canSaveType(draft: TypeDraft): boolean {
  return draft.name.trim() !== "";
}

/** "a Meeting" / "an Idea". */
export function withArticle(name: string): string {
  const n = name.trim();
  return `${/^[aeiou]/i.test(n) ? "an" : "a"} ${n}`;
}

/**
 * The line under the title, in three parts so the middle one is drawn as code:
 * "A page becomes a Meeting when it says `type: meeting`, or when it has the
 * required properties below. Agents set the type when they create a page."
 */
export function typeIntro(name: string): { lead: string; code: string; rest: string } {
  const n = name.trim();
  return {
    lead: n ? `A page becomes ${withArticle(n)} when it says` : "A page becomes this type when it says",
    code: `type: ${n ? typeKeyOf(n) : "its name"}`,
    rest: ", or when it has the required properties below. Agents set the type when they create a page.",
  };
}

function pages(n: number): string {
  if (n === 0) return "No pages";
  return n === 1 ? "1 page" : `${n.toLocaleString("en-US")} pages`;
}

export interface PreviewLine {
  mark: "yes" | "maybe";
  text: string;
  /** "38 pages"; empty while the count is still out. */
  count: string;
}

/**
 * The two dashed lines above the buttons: what happens to pages that have
 * every required property, and to pages that have only some. With nothing
 * required there is one plain hint and no count.
 */
export function previewLines(
  name: string,
  rows: readonly TypeRow[],
  counts: { filed: number; partial: number } | null,
): { hint: string } | { lines: PreviewLine[] } {
  const required = wireProperties(rows).filter((p) => p.required).length;
  const n = name.trim() || "this type";
  if (required === 0) return { hint: "Mark a property as required, and a page that has it is filed here without anyone setting its type." };
  const has = required === 1 ? "Has the required property" : required === 2 ? "Has both required properties" : `Has all ${required} required properties`;
  const lines: PreviewLine[] = [{ mark: "yes", text: `${has} → filed as ${n}`, count: counts ? pages(counts.filed) : "" }];
  if (required > 1) {
    lines.push({ mark: "maybe", text: `Has only some of them → not filed, stays as it is`, count: counts ? pages(counts.partial) : "" });
  } else if (counts && counts.partial > 0) {
    lines.push({ mark: "maybe", text: "Fits another type just as well → not filed", count: pages(counts.partial) });
  }
  return { lines };
}

/**
 * The Types group's rows: every type pages have, then the set-up types no page
 * has yet (so a new type shows up before its first page), by name.
 */
export function withEmptyTypes(counts: readonly TypeCount[], defs: readonly PageType[] | null): TypeCount[] {
  if (!defs || defs.length === 0) return [...counts];
  const have = new Set(counts.filter((t) => t.count > 0).map((t) => typeKeyOf(t.value)));
  const empty = defs
    .filter((d) => !have.has(d.key))
    .map((d) => ({ value: d.name, count: 0 }))
    .sort((a, b) => a.value.localeCompare(b.value));
  return [...counts, ...empty];
}

/** The set-up type a list's type value names, whatever its case. */
export function typeDefOf(value: string, defs: readonly PageType[] | null): PageType | null {
  const key = typeKeyOf(value);
  return defs?.find((d) => d.key === key) ?? null;
}

/**
 * What the View menu says about the open type's list: the properties that
 * file a page under it, the bold part apart. Null when nobody set the type up.
 */
export function typeSummary(def: PageType | null): { lead: string; value: string } | null {
  if (!def) return null;
  const required = def.properties.filter((p) => p.required).map((p) => p.key);
  if (required.length > 0) return { lead: "Filed by", value: required.join(", ") };
  if (def.properties.length === 0) return { lead: "No properties yet", value: "" };
  return { lead: def.properties.length === 1 ? "1 property" : `${def.properties.length} properties`, value: "" };
}

/**
 * What a new page of this type starts with besides `type:`: each of the type's
 * properties as an empty key, in the type's order, so the page shows the
 * fields to fill in. Keys the seed already sets are left to it.
 */
export function typeSeedKeys(def: PageType | null, already: readonly string[] = []): string[] {
  if (!def) return [];
  const skip = new Set(["type", ...already].map((k) => k.toLowerCase()));
  return def.properties.map((p) => p.key).filter((k) => !skip.has(k.toLowerCase()));
}

type Refusal = { status?: number; body?: { code?: string } } | null | undefined;

/** A refused save, delete or load, in plain words. The server's `code` decides, never its wording. */
export function typeError(action: "save" | "delete" | "load", error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (code === "not_admin" || e?.status === 403) return "Only a workspace owner or admin can change types.";
  if (code === "too_many_types") return "This workspace has as many types as it can hold. Delete one first.";
  if (code === "too_many_properties") return `A type can have ${TYPE_PROPERTIES_MAX} properties at most.`;
  if (code === "reserved_property") return "One of these property names is one Noam keeps for itself. Pick another.";
  if (code === "duplicate_property") return "A property is listed twice.";
  if (code === "invalid_property" || code === "invalid_properties" || code === "invalid_kind") return "One of these properties can't be saved. Check its name.";
  if (code === "invalid_name" || code === "invalid_characters" || code === "key_mismatch") return "That name can't be used. Try another.";
  if (code === "body_too_large") return "That is too much for one type. Remove a few properties.";
  if (code === "type_not_found") return "This type is no longer there.";
  if (action === "load") return "Couldn't load this type. Try again.";
  return action === "save" ? "Couldn't save the type. Try again." : "Couldn't delete the type. Try again.";
}
