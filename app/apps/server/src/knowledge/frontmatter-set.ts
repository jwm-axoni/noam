/**
 * Set or clear ONE flat frontmatter property as one minimal span edit — the
 * write behind a board card moved to another lane and a table cell edit.
 *
 * Only a plain `key: scalar` line is ever touched. A key whose value is a
 * list, a block scalar (`|`, `>`), a mapping, an anchor/alias, or a key that
 * appears twice is REFUSED, never rewritten, like the desktop's Properties
 * panel (`lib/frontmatter/parse.ts`): refusal is the safe direction, because it
 * leaves the file exactly as it was. Every other byte of the note (the other
 * keys, comments, the key's own trailing comment, line endings) is kept.
 *
 * The frontmatter block is found exactly as `markdown.ts frontmatterLines`
 * finds it (optional BOM, a first line of `---`, closed by `---` or `...`), so
 * what this writes is what the readers (`/types`, `/notes-list`, the sweep's
 * type lookup) see.
 */

import type { TextOp } from "../mcp/doc-writer.js";

export type SetPropertyErrorCode =
  | "invalid_key"
  | "invalid_value"
  | "unsupported_frontmatter"
  | "unsupported_value"
  | "duplicate_key";

export class SetPropertyError extends Error {
  constructor(
    readonly code: SetPropertyErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Keys a board or table may write: a plain identifier-ish name, no YAML syntax. */
export const PROPERTY_KEY = /^[A-Za-z0-9_][A-Za-z0-9_ -]{0,62}[A-Za-z0-9_]$|^[A-Za-z0-9_]$/;
export const PROPERTY_VALUE_MAX = 500;
/** Keys a view never writes: identity/kind markers the server and sync rely on. */
const RESERVED = /^noam_/;

const YAML_RESERVED_PLAIN =
  /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF)$/;
const YAML_NUMBERISH =
  /^[-+]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Safe to write unquoted: starts with a letter/digit, no `: ` or ` #`, no YAML indicators. */
// No `'`: the list reader's comment strip treats it as an opening quote, so
// `Won't fix # note` would read back with its comment.
const PLAIN_SAFE = /^[A-Za-z0-9][A-Za-z0-9 ._/()+&-]*$/;

/**
 * The YAML text for a value. Plain when YAML reads it back as the same
 * string (or, for `YYYY-MM-DD`, as the date the desktop writes unquoted), else
 * a JSON string, which is a valid YAML double-quoted scalar.
 */
export function serializePropertyValue(value: string): string {
  if (DATE.test(value) && isRealDate(value)) return value;
  const plain =
    PLAIN_SAFE.test(value) &&
    !/\s$/.test(value) &&
    !YAML_RESERVED_PLAIN.test(value) &&
    !YAML_NUMBERISH.test(value) &&
    // A date-shaped value that is no real day reads as an invalid timestamp to YAML 1.1.
    !DATE.test(value);
  return plain ? value : JSON.stringify(value);
}

function isRealDate(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function validate(key: string, value: string | null): void {
  if (!PROPERTY_KEY.test(key) || RESERVED.test(key)) {
    throw new SetPropertyError("invalid_key", "property names are letters, digits, spaces, - and _ (not noam_*)");
  }
  if (value !== null) validateValue(value);
}

function validateValue(value: string): void {
  if (value.length > PROPERTY_VALUE_MAX) {
    throw new SetPropertyError("invalid_value", `a value is at most ${PROPERTY_VALUE_MAX} characters`);
  }
  // No line breaks, no C0/C1 controls, no bidi or zero-width characters.
  if (/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/.test(value)) {
    throw new SetPropertyError("invalid_value", "a value is one line of plain text");
  }
  if (value.trim() !== value || value === "") {
    throw new SetPropertyError("invalid_value", "a value has no leading or trailing spaces; send null to clear it");
  }
}

interface Line {
  /** Absolute offset of the line's first character. */
  start: number;
  /** Absolute offset just past the line's text (before its line break). */
  end: number;
  text: string;
}

function splitLines(markdown: string, from: number): Line[] {
  const out: Line[] = [];
  let at = from;
  while (at <= markdown.length) {
    const nl = markdown.indexOf("\n", at);
    const stop = nl < 0 ? markdown.length : nl;
    const end = stop > at && markdown[stop - 1] === "\r" ? stop - 1 : stop;
    out.push({ start: at, end, text: markdown.slice(at, end) });
    if (nl < 0) break;
    at = nl + 1;
  }
  return out;
}

/** The `key:` prefix of a top-level line, unquoted, plus where its value starts. */
function keyOf(line: string): { key: string; valueAt: number } | null {
  if (line.trim() === "" || /^\s/.test(line) || line.startsWith("#")) return null;
  const match = /^("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^:]+):(?=\s|$)/.exec(line);
  if (!match) return null;
  let key = match[1]!.trim();
  if (key.startsWith('"') && key.endsWith('"') && key.length >= 2) {
    try {
      key = JSON.parse(key) as string;
    } catch {
      return null;
    }
  } else if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    key = key.slice(1, -1).replace(/''/g, "'");
  }
  return { key, valueAt: match[0].length };
}

/** End (exclusive) of the quoted string at the start of `tail`, or null if it doesn't close on this line. */
function quotedEnd(tail: string): number | null {
  const q = tail[0];
  for (let i = 1; i < tail.length; i++) {
    if (q === '"' && tail[i] === "\\") {
      i++;
      continue;
    }
    if (tail[i] !== q) continue;
    if (q === "'" && tail[i + 1] === "'") {
      i++;
      continue;
    }
    return i + 1;
  }
  return null;
}

/** End (exclusive, relative to `tail`) of the scalar token at the start of `tail`, or null if unsupported. */
function scalarEnd(tail: string): number | null {
  if (tail.startsWith('"') || tail.startsWith("'")) {
    const end = quotedEnd(tail);
    // Only spaces or a ` # comment` may follow a quoted scalar; YAML rejects anything else there.
    return end !== null && /^(?:\s*|\s+#.*)$/.test(tail.slice(end)) ? end : null;
  }
  // Plain scalar: flow collections, block scalars, anchors, aliases, tags and
  // directives are not a single flat value.
  if (/^[\[{|>&*!%@`]/.test(tail)) return null;
  const comment = /\s#/.exec(tail);
  return (comment ? tail.slice(0, comment.index) : tail).trimEnd().length;
}

/** Whether a flow collection opened at the start of `tail` closes on this line (quotes respected). */
function flowClosesOnLine(tail: string): boolean {
  let depth = 0;
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i]!;
    if (c === '"' || c === "'") {
      const e = quotedEnd(tail.slice(i));
      if (e === null) return false;
      i += e - 1;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return true;
    } else if (c === "#" && depth > 0 && /\s/.test(tail[i - 1] ?? "")) return false;
  }
  return false;
}

function unquoted(token: string): string {
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    try {
      return JSON.parse(token) as string;
    } catch {
      return token;
    }
  }
  if (token.length >= 2 && token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
  return token;
}

/**
 * The ops that set `key` to `value` (null clears it: the key's line goes).
 * `[]` when nothing would change. Throws {@link SetPropertyError}.
 */
export function planSetProperty(markdown: string, key: string, value: string | null): TextOp[] {
  validate(key, value);
  return planWrite(markdown, key, value, value === null ? null : serializePropertyValue(value));
}

/**
 * The same minimal span edit for one of the server's own `noam_*` keys (a
 * page's icon). Not reachable from the property route, which refuses those
 * keys: the caller validates the value. `serialized` is the YAML written as
 * is, so a version marker stays the bare number the readers expect.
 */
export function planSetReserved(markdown: string, key: string, value: string | null, serialized: string | null = value): TextOp[] {
  if (!/^noam_[a-z_]{1,48}$/.test(key)) throw new SetPropertyError("invalid_key", "not a presentation key");
  return planWrite(markdown, key, value, serialized);
}

interface Located {
  bom: number;
  lines: Line[];
  eol: string;
  /** The key as it is written on a new line. */
  yamlKey: string;
  /** Index of the closing fence's line; -1 when the note has no frontmatter block. */
  close: number;
  found: { index: number; valueAt: number } | null;
}

/**
 * Find `key`'s line in a flat frontmatter block, refusing every shape in the
 * block that makes a line look like a key it is not.
 */
function locate(markdown: string, key: string): Located {
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const lines = splitLines(markdown, bom);
  const eol = /\r\n/.test(markdown) ? "\r\n" : "\n";
  const yamlKey = PROPERTY_KEY.test(key) && !/[: #]/.test(key) ? key : JSON.stringify(key);

  if (lines[0]?.text.trim() !== "---") return { bom, lines, eol, yamlKey, close: -1, found: null };
  const close = lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line.text));
  if (close < 0) {
    throw new SetPropertyError("unsupported_frontmatter", "the frontmatter block is not closed");
  }

  let found: { index: number; valueAt: number } | null = null;
  let seenKey = false;
  for (let i = 1; i < close; i++) {
    const text = lines[i]!.text;
    if (text.trim() === "" || text.startsWith("#")) continue;
    // An indented or `- ` line belongs to the key above it. Before any key, the
    // root mapping itself is indented (or is a list): nothing here is a flat
    // `key: value` line, and a line written at column 0 would break it.
    if (/^\s/.test(text) || /^-(?:\s|$)/.test(text)) {
      if (!seenKey) throw new SetPropertyError("unsupported_frontmatter", "the frontmatter is not a flat list of keys");
      continue;
    }
    // `status:done` is no key to YAML but is one to the reader that fills the
    // board; writing a second `status:` beside it would never show.
    if (text.startsWith(`${key}:`) && !/^(?:\s|$)/.test(text.slice(key.length + 1))) {
      throw new SetPropertyError("unsupported_frontmatter", `"${key}" is written in a way this can't change`);
    }
    const k = keyOf(text);
    // A column-0 line that is no `key:` (the rest of a `{…}` map, a `? key`,
    // a stray word) is a shape this doesn't model.
    if (!k) throw new SetPropertyError("unsupported_frontmatter", "the frontmatter has a line this can't read");
    seenKey = true;
    // A quoted value or a `{…}` / `[…]` that runs onto the next lines makes
    // those lines look like keys they are not; nothing can be changed safely.
    const t = text.slice(k.valueAt).trimStart();
    if ((t.startsWith('"') || t.startsWith("'")) && scalarEnd(t) === null) {
      throw new SetPropertyError("unsupported_frontmatter", "a quoted value spans more than one line or has text after it");
    }
    if ((t.startsWith("{") || t.startsWith("[")) && !flowClosesOnLine(t)) {
      throw new SetPropertyError("unsupported_frontmatter", "a list or mapping spans more than one line");
    }
    if (k.key !== key) continue;
    if (found) throw new SetPropertyError("duplicate_key", `"${key}" appears more than once`);
    found = { index: i, valueAt: k.valueAt };
  }
  return { bom, lines, eol, yamlKey, close, found };
}

function planWrite(markdown: string, key: string, value: string | null, serialized: string | null): TextOp[] {
  const { bom, lines, eol, yamlKey, close, found } = locate(markdown, key);
  if (close < 0) {
    if (serialized === null) return [];
    return [{ index: bom, deleteLength: 0, insert: `---${eol}${yamlKey}: ${serialized}${eol}---${eol}` }];
  }

  if (!found) {
    if (serialized === null) return [];
    const at = lines[close]!.start;
    return [{ index: at, deleteLength: 0, insert: `${yamlKey}: ${serialized}${eol}` }];
  }

  const line = lines[found.index]!;
  // A continuation (an indented line, or a `- item` at the key's column, past
  // any blank or comment lines) means the value is a block list or a
  // multi-line scalar.
  let n = found.index + 1;
  while (n < close && (lines[n]!.text.trim() === "" || lines[n]!.text.trimStart().startsWith("#"))) n++;
  const next = n < close ? lines[n]!.text : null;
  if (next !== null && (/^\s/.test(next) || /^-(?:\s|$)/.test(next))) {
    throw new SetPropertyError("unsupported_value", `"${key}" holds a list or a multi-line value`);
  }
  const rest = line.text.slice(found.valueAt);
  const lead = rest.length - rest.trimStart().length;
  const tail = rest.slice(lead);
  const empty = tail === "" || tail.startsWith("#");
  // Checked before a clear too: deleting an anchor, a block scalar's header or
  // half a flow list would break the lines it leaves behind.
  let end = 0;
  if (!empty) {
    const e = scalarEnd(tail);
    if (e === null || e === 0) {
      throw new SetPropertyError("unsupported_value", `"${key}" holds a list, a mapping or a multi-line value`);
    }
    end = e;
  }

  if (serialized === null) {
    const after = lines[found.index + 1]!;
    return [{ index: line.start, deleteLength: after.start - line.start, insert: "" }];
  }
  if (empty) {
    // `key:` or `key: # note` — an empty value; keep any comment after it.
    const at = line.start + found.valueAt;
    return [{ index: at, deleteLength: lead, insert: ` ${serialized}${tail === "" ? "" : " "}` }];
  }
  const from = line.start + found.valueAt + lead;
  const current = tail.slice(0, end);
  // A plain `null` / `~` / `true` is no string to YAML, so it only equals the
  // value when it is quoted; the plain spelling of a value is `serialized`.
  if (current === serialized || (/^["']/.test(current) && unquoted(current) === value)) return [];
  return [{ index: from, deleteLength: end, insert: serialized }];
}

/** How many items a list this writes may hold. */
export const LIST_ITEMS_MAX = 50;
/** Keys a list edit may touch: `PROPERTY_KEY` in any script (a key outside ASCII is written quoted). */
export const LIST_KEY = /^[\p{L}\p{N}_](?:[\p{L}\p{N}_ -]{0,62}[\p{L}\p{N}_])?$/u;

/** The items of a one-line flow list `[a, "b"]` with each item's own text, or null when it is no flat list. */
function flowItems(tail: string): { items: Array<{ value: string; token: string }>; end: number } | null {
  const items: Array<{ value: string; token: string }> = [];
  let at = 1;
  let start = 1;
  const push = (to: number): boolean => {
    const token = tail.slice(start, to).trim();
    if (token === "") return items.length === 0 && tail.slice(1, to).trim() === "";
    const end = scalarEnd(token);
    if (end === null || end !== token.length) return false;
    items.push({ value: unquoted(token), token });
    return true;
  };
  while (at < tail.length) {
    const c = tail[at]!;
    if (c === '"' || c === "'") {
      const e = quotedEnd(tail.slice(at));
      if (e === null) return null;
      at += e;
      continue;
    }
    if (c === "[" || c === "{" || c === "}") return null;
    if (c === ",") {
      if (!push(at) || tail.slice(start, at).trim() === "") return null;
      start = at + 1;
    } else if (c === "]") {
      if (!push(at)) return null;
      // Only spaces or a comment may follow the list.
      return /^(?:\s*|\s+#.*)$/.test(tail.slice(at + 1)) ? { items, end: at + 1 } : null;
    }
    at++;
  }
  return null;
}

/**
 * Change the LIST one flat frontmatter key holds, as one minimal span edit:
 * `change` gets the items the key has now (a single value counts as one, a
 * missing or empty key as none) and returns the items it should have. No items
 * left removes the key's lines. A one-line `[a, b]` and a block list of
 * `- item` lines each keep their style, and an item that stays keeps its own
 * text; a single value becomes a one-line list. Any other shape (a mapping, a
 * block scalar, a list with comments or blank lines inside it) is refused and
 * nothing is written. Throws {@link SetPropertyError}.
 */
export function planEditList(markdown: string, key: string, change: (items: string[]) => string[]): TextOp[] {
  if (!LIST_KEY.test(key) || RESERVED.test(key)) {
    throw new SetPropertyError("invalid_key", "property names are letters, digits, spaces, - and _ (not noam_*)");
  }
  const { bom, lines, eol, yamlKey, close, found } = locate(markdown, key);
  const refuse = (): never => {
    throw new SetPropertyError("unsupported_value", `"${key}" is written in a way this can't change`);
  };
  const wanted = (current: Array<{ value: string; token: string }>): { same: boolean; tokens: string[] } => {
    const next = change(current.map((i) => i.value));
    if (next.length > LIST_ITEMS_MAX) {
      throw new SetPropertyError("invalid_value", `a list holds at most ${LIST_ITEMS_MAX} items`);
    }
    const left = [...current];
    const tokens = next.map((value) => {
      const at = left.findIndex((i) => i.value === value);
      if (at >= 0) return left.splice(at, 1)[0]!.token;
      validateValue(value);
      return JSON.stringify(value);
    });
    const same = next.length === current.length && next.every((value, i) => value === current[i]!.value);
    return { same, tokens };
  };
  const flow = (tokens: string[]) => `[${tokens.join(", ")}]`;
  const shrink = (from: number, to: number, insert: string): TextOp[] => {
    const span = markdown.slice(from, to);
    if (span === insert) return [];
    let prefix = 0;
    const max = Math.min(span.length, insert.length);
    while (prefix < max && span.charCodeAt(prefix) === insert.charCodeAt(prefix)) prefix++;
    let suffix = 0;
    while (suffix < max - prefix && span.charCodeAt(span.length - 1 - suffix) === insert.charCodeAt(insert.length - 1 - suffix)) suffix++;
    return [{ index: from + prefix, deleteLength: span.length - prefix - suffix, insert: insert.slice(prefix, insert.length - suffix) }];
  };

  if (close < 0) {
    const next = wanted([]);
    if (next.tokens.length === 0) return [];
    return [{ index: bom, deleteLength: 0, insert: `---${eol}${yamlKey}: ${flow(next.tokens)}${eol}---${eol}` }];
  }
  if (!found) {
    const next = wanted([]);
    if (next.tokens.length === 0) return [];
    return [{ index: lines[close]!.start, deleteLength: 0, insert: `${yamlKey}: ${flow(next.tokens)}${eol}` }];
  }

  const line = lines[found.index]!;
  const rest = line.text.slice(found.valueAt);
  const lead = rest.length - rest.trimStart().length;
  const tail = rest.slice(lead);
  const empty = tail === "" || tail.startsWith("#");

  // The `- item` lines right under the key, when its own line holds no value.
  const block: Array<{ value: string; token: string; line: Line; indent: string }> = [];
  let n = found.index + 1;
  if (empty) {
    for (; n < close; n++) {
      const m = /^(\s*)-(?:\s+(.*))?$/.exec(lines[n]!.text);
      if (!m) break;
      const body = (m[2] ?? "").trim();
      const end = body === "" ? null : scalarEnd(body);
      // An item with a comment after it, an empty item or a nested value is not a plain list item.
      if (end === null || end !== body.length) return refuse();
      block.push({ value: unquoted(body), token: body, line: lines[n]!, indent: m[1]! });
    }
  }
  // Whatever follows (past blank and comment lines) must be the next key: an
  // indented line or another `- item` there means a shape this doesn't model.
  let after = n;
  while (after < close && (lines[after]!.text.trim() === "" || lines[after]!.text.trimStart().startsWith("#"))) after++;
  if (after < close && (/^\s/.test(lines[after]!.text) || /^-(?:\s|$)/.test(lines[after]!.text))) return refuse();

  const removeLines = (lastIndex: number): TextOp[] => [
    { index: line.start, deleteLength: lines[lastIndex + 1]!.start - line.start, insert: "" },
  ];

  if (block.length > 0) {
    const next = wanted(block);
    if (next.same) return [];
    if (next.tokens.length === 0) return removeLines(n - 1);
    const indent = block[0]!.indent;
    const from = block[0]!.line.start;
    const to = block[block.length - 1]!.line.end;
    return shrink(from, to, next.tokens.map((token) => `${indent}- ${token}`).join(eol));
  }

  if (empty) {
    const next = wanted([]);
    if (next.tokens.length === 0) return [];
    // `key:` or `key: # note`: keep any comment after the new value.
    return [{ index: line.start + found.valueAt, deleteLength: lead, insert: ` ${flow(next.tokens)}${tail === "" ? "" : " "}` }];
  }

  const from = line.start + found.valueAt + lead;
  let current: Array<{ value: string; token: string }>;
  let end: number;
  if (tail.startsWith("[")) {
    const parsed = flowItems(tail);
    if (!parsed) return refuse();
    current = parsed.items;
    end = parsed.end;
  } else {
    const e = scalarEnd(tail);
    if (e === null || e === 0) return refuse();
    current = [{ value: unquoted(tail.slice(0, e)), token: tail.slice(0, e) }];
    end = e;
  }
  const next = wanted(current);
  if (next.same) return [];
  if (next.tokens.length === 0) return removeLines(found.index);
  return shrink(from, from + end, flow(next.tokens));
}
