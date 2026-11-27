import { frontmatterEntries } from "../knowledge/markdown.js";
import type { TypeDef } from "./defs.js";

/**
 * Which type a page is, read from its frontmatter window and the workspace's
 * type definitions. Pure.
 *
 *   1. A page that says its type (`type: meeting`, one value or a list) is
 *      those types and nothing else. A value that names a type the workspace
 *      set up reads as that type's name whatever its case (`meeting` is
 *      "Meeting"), so one type is one row; any other value is kept as written.
 *   2. A page with no `type` that carries EVERY required property of a type
 *      is that type ("filed" without anybody filing it). A property counts
 *      when its key is there with a value; an empty `date:` does not. When
 *      it fits several, the one asking for the MOST properties wins (a page
 *      with a date and participants is a Meeting, not a dated Log).
 *   3. Anything else has no type. A tie between two types is not guessed.
 *
 * A type with no required property never claims a page under rule 2: with
 * nothing to ask for, it would claim every page.
 *
 * Callers skip hidden kinds themselves (`isHiddenHead`).
 */

/** The keys of a frontmatter window that hold a value. */
function filledKeys(head: string): { explicit: string[]; filled: Set<string> } {
  const filled = new Set<string>();
  let explicit: string[] = [];
  for (const e of frontmatterEntries(head)) {
    if (e.key === "type") explicit = [...new Set(e.values)];
    else if (e.values.length > 0) filled.add(e.key);
  }
  return { explicit, filled };
}

const required = (def: TypeDef): string[] => def.properties.filter((p) => p.required).map((p) => p.key);

/** The keys of a frontmatter window that hold a value (never `type`), for the Inbox's suggestion. */
export const filledKeysOf = (head: string): Set<string> => filledKeys(head).filled;

/** A type value as lists name it: the set-up type's own name when it is one, else as written. */
export function canonicalType(value: string, defs: readonly TypeDef[]): string {
  if (defs.length === 0) return value;
  const key = value.trim().toLowerCase();
  return defs.find((d) => d.key === key)?.name ?? value;
}

/** The types of one page, as every list, count and rule reads them. */
export function effectiveTypes(head: string, defs: readonly TypeDef[]): string[] {
  const { explicit, filled } = filledKeys(head);
  if (defs.length === 0) return explicit;
  if (explicit.length > 0) return [...new Set(explicit.map((v) => canonicalType(v, defs)))];
  let hit: TypeDef | null = null;
  let most = 0;
  let tied = false;
  for (const def of defs) {
    const need = required(def);
    if (need.length === 0 || need.length < most || !need.every((k) => filled.has(k))) continue;
    tied = need.length === most;
    hit = def;
    most = need.length;
  }
  return hit && !tied ? [hit.name] : [];
}

export type TypeFit = "says" | "filed" | "partial" | "none";

/**
 * How one page stands to ONE type, for the type window's two preview lines:
 * `says` its `type` names it, `filed` it has no type and every required
 * property, `partial` it has no type and some but not all of them.
 */
export function fitOf(head: string, def: TypeDef): TypeFit {
  const { explicit, filled } = filledKeys(head);
  if (explicit.length > 0) return explicit.some((v) => v.trim().toLowerCase() === def.key) ? "says" : "none";
  const need = required(def);
  if (need.length === 0) return "none";
  const have = need.filter((k) => filled.has(k)).length;
  return have === need.length ? "filed" : have > 0 ? "partial" : "none";
}

/**
 * The SQL prefilter for a scan that needs every page's types: a page can only
 * have one if its frontmatter mentions `type` or the first required property
 * of some definition (`scanHeads` takes any-of needles).
 */
export function typeNeedles(defs: readonly TypeDef[]): string[] {
  const out = new Set<string>(["type"]);
  for (const def of defs) {
    const need = required(def);
    if (need.length > 0) out.add(need[0]);
  }
  return [...out];
}
