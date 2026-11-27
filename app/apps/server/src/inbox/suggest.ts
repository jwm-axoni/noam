import { frontmatterTags } from "../knowledge/markdown.js";
import type { TypeDef } from "../pagetypes/defs.js";
import { filledKeysOf } from "../pagetypes/match.js";

/**
 * "Looks like a Meeting": the type the Inbox offers for a page that has none.
 * Pure, and only ever a suggestion: nothing is filed until someone says so.
 *
 *   properties  the set-up type whose required properties the page carries the
 *               most of (at least one; a page with all of them is usually
 *               filed already, and is here only when two types tie)
 *   tag         one of the page's tags is a type's name ("meeting", "meetings")
 *   name        a word of the page's name is a type's name ("Meeting with Ana")
 *
 * `known` is every type the workspace has: the set-up ones by name, then the
 * values pages already say. The first match in that order wins, so a set-up
 * type beats a value some page happens to use.
 */
export interface TypeSuggestion {
  type: string;
  why: "properties" | "tag" | "name";
}

const norm = (s: string) => s.trim().toLowerCase();

/** `meeting` matches `meeting` and `meetings`; `policy` matches `policies`. */
function sameWord(word: string, typeKey: string): boolean {
  if (word === typeKey) return true;
  const plural = (w: string) => (w.endsWith("y") && w.length > 2 ? `${w.slice(0, -1)}ies` : `${w}s`);
  return plural(word) === typeKey || plural(typeKey) === word;
}

export function suggestType(input: {
  head: string;
  /** The page's name: its file stem. */
  stem: string;
  defs: readonly TypeDef[];
  known: readonly string[];
}): TypeSuggestion | null {
  const filled = filledKeysOf(input.head);
  let best: { def: TypeDef; have: number; share: number } | null = null;
  for (const def of input.defs) {
    const need = def.properties.filter((p) => p.required).map((p) => p.key);
    const have = need.filter((k) => filled.has(k)).length;
    if (have === 0) continue;
    const share = have / need.length;
    if (!best || have > best.have || (have === best.have && share > best.share)) best = { def, have, share };
  }
  if (best) return { type: best.def.name, why: "properties" };

  const tags = frontmatterTags(input.head).map(norm);
  for (const type of input.known) {
    const key = norm(type);
    if (key && tags.some((t) => sameWord(t, key))) return { type, why: "tag" };
  }
  const words = norm(input.stem).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
  for (const type of input.known) {
    const key = norm(type);
    // A type named in several words ("Call notes") is matched whole, in order.
    const parts = key.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (parts.length === 0) continue;
    const hit =
      parts.length === 1
        ? words.some((w) => sameWord(w, parts[0]))
        : words.some((_, i) => parts.every((p, j) => words[i + j] !== undefined && sameWord(words[i + j], p)));
    if (hit) return { type, why: "name" };
  }
  return null;
}

export const MAX_FILE_TYPE = 40;

export class FileTypeError extends Error {}

/**
 * The value "File it" writes as the page's `type`: one line, 40 characters at
 * most, and when it names a set-up type in any case, that type's own name.
 */
export function fileTypeValue(raw: unknown, defs: readonly TypeDef[]): string {
  if (typeof raw !== "string") throw new FileTypeError("type must be text");
  const value = raw.trim();
  if (value === "" || value.length > MAX_FILE_TYPE) throw new FileTypeError(`A type's name is 1 to ${MAX_FILE_TYPE} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/.test(value)) {
    throw new FileTypeError("A type's name is one line of plain text");
  }
  return defs.find((d) => d.key === norm(value))?.name ?? value;
}
