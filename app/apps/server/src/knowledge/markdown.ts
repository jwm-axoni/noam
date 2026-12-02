/**
 * Conservative extraction of the flat frontmatter Noam's Properties editor can
 * represent. This reader never rewrites Markdown. Unsupported nested values are
 * skipped while ordinary text, scalar lists, and block lists are indexed.
 */

export type IndexedValueType = "text" | "number" | "boolean" | "date" | "datetime";

export interface IndexedPropertyValue {
  propertyId: string;
  order: number;
  type: IndexedValueType;
  text: string | null;
  number: number | null;
  boolean: boolean | null;
}

export interface IndexedLabel {
  propertyId: string;
  label: string;
  kind: "label" | "tag";
}

export interface IndexedRelationship {
  relationshipId: string;
  targetDocumentId: string;
  order: number;
}

export interface KnowledgeProjection {
  documentId: string | null;
  properties: IndexedPropertyValue[];
  labels: IndexedLabel[];
  relationships: IndexedRelationship[];
}

export interface KnowledgeCatalogProperty {
  id: string;
  key: string;
  type: {
    kind: "text" | "number" | "checkbox" | "date" | "datetime" | "url" | "label" | "tag" | "alias";
    cardinality: "one" | "many";
  };
  allowedLabelIds?: string[];
}

export interface KnowledgeCatalog {
  properties: KnowledgeCatalogProperty[];
  labels: Array<{ id: string; name: string }>;
}

interface Scalar {
  type: IndexedValueType;
  value: string | number | boolean;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
// Keep these byte-for-byte aligned with the portable desktop codecs.
const DEFINITION_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const DOCUMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROPERTY_KINDS = new Set([
  "text", "number", "checkbox", "date", "datetime", "url", "label", "tag", "alias",
]);
const CATALOG_COLOR = /^(#[0-9a-fA-F]{6}|[a-z][a-z0-9_-]{0,31})$/;

function unquote(input: string): string {
  if (input.length < 2) return input;
  if (input.startsWith('"') && input.endsWith('"')) {
    try {
      return JSON.parse(input) as string;
    } catch {
      return input.slice(1, -1);
    }
  }
  if (input.startsWith("'") && input.endsWith("'")) {
    return input.slice(1, -1).replace(/''/g, "'");
  }
  return input;
}

function stripComment(input: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (quote === '"' && char === "\\") {
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = quote === char ? null : quote ?? char;
      continue;
    }
    if (char === "#" && quote === null && (i === 0 || /\s/.test(input[i - 1]!))) {
      return input.slice(0, i).trimEnd();
    }
  }
  return input.trimEnd();
}

function splitFlowList(input: string): string[] | null {
  if (!input.startsWith("[") || !input.endsWith("]")) return null;
  const body = input.slice(1, -1);
  if (body.trim() === "") return [];
  const values: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (quote === '"' && char === "\\") {
      current += char + (body[++i] ?? "");
      continue;
    }
    if (char === "'" || char === '"') {
      quote = quote === char ? null : quote ?? char;
      current += char;
      continue;
    }
    if (quote === null && (char === "[" || char === "]" || char === "{" || char === "}")) {
      return null;
    }
    if (char === "," && quote === null) {
      values.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (quote !== null) return null;
  values.push(current.trim());
  return values;
}

function scalar(input: string): Scalar | null {
  const raw = stripComment(input).trim();
  const quoted =
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"));
  const token = unquote(raw);
  if (token === "") return { type: "text", value: "" };
  if (quoted) return { type: "text", value: token };
  if (token === "true" || token === "false") {
    return { type: "boolean", value: token === "true" };
  }
  if (NUMBER.test(token)) {
    const value = Number(token);
    if (Number.isFinite(value)) return { type: "number", value };
  }
  if (DATE.test(token)) return { type: "date", value: token };
  if (DATETIME.test(token)) return { type: "datetime", value: token };
  if (/^[\[|>&*!{]/.test(token)) return null;
  return { type: "text", value: token };
}

function frontmatterLines(markdown: string): string[] {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return [];
  const close = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
  return close < 0 ? [] : lines.slice(1, close);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function catalogText(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value === value.trim();
}

/** Parse the portable catalog note. Invalid or lookalike notes have no authority. */
export function parseKnowledgeCatalog(markdown: string): KnowledgeCatalog | null {
  const header = new Map(entries(markdown).map((entry) => [entry.key, scalar(entry.values[0] ?? "")]));
  if (header.get("noam_kind")?.value !== "knowledge-schema" ||
      header.get("noam_knowledge_version")?.value !== 1) return null;

  const normalized = markdown.replace(/^\uFEFF/, "");
  const frontmatter = /^(?:---\r?\n)[\s\S]*?\r?\n(?:---|\.\.\.)\s*\r?\n([\s\S]*)$/.exec(normalized);
  const fence = frontmatter && /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/.exec(frontmatter[1]!.trim());
  if (!fence) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence[1]!);
  } catch {
    return null;
  }
  const root = record(parsed);
  if (!root || !exactKeys(root, ["version", "properties", "labels", "relationships"]) ||
      root.version !== 1 || !Array.isArray(root.properties) || !Array.isArray(root.labels) ||
      !Array.isArray(root.relationships)) return null;

  const labels: Array<{ id: string; name: string }> = [];
  const labelIds = new Set<string>();
  for (const value of root.labels) {
    const row = record(value);
    if (!row || !exactKeys(row, ["id", "name", "color"]) ||
        !catalogText(row.id) || !DEFINITION_ID.test(row.id) ||
        !catalogText(row.name) || labelIds.has(row.id)) return null;
    if (row.color !== undefined && (
      !catalogText(row.color) || !CATALOG_COLOR.test(row.color)
    )) return null;
    labelIds.add(row.id);
    labels.push({ id: row.id, name: row.name });
  }

  const properties: KnowledgeCatalogProperty[] = [];
  const propertyIds = new Set<string>();
  const propertyKeys = new Set<string>();
  for (const value of root.properties) {
    const row = record(value);
    const type = row && record(row.type);
    if (!row || !exactKeys(row, ["id", "key", "name", "type", "allowedLabelIds"]) || !type ||
        !exactKeys(type, ["kind", "cardinality"]) ||
        !catalogText(row.id) || !DEFINITION_ID.test(row.id) ||
        !catalogText(row.key) || /[\r\n:]/.test(row.key) ||
        row.key === "noam_document_id" || row.key === "noam_relationships" ||
        !catalogText(row.name) ||
        !catalogText(type.kind) || !PROPERTY_KINDS.has(type.kind) ||
        (type.cardinality !== "one" && type.cardinality !== "many") ||
        propertyIds.has(row.id) || propertyKeys.has(row.key)) return null;
    if (["number", "checkbox", "date", "datetime", "url"].includes(type.kind) && type.cardinality !== "one") return null;
    if (["tag", "alias"].includes(type.kind) && type.cardinality !== "many") return null;
    let allowedLabelIds: string[] | undefined;
    if (row.allowedLabelIds !== undefined) {
      if (!Array.isArray(row.allowedLabelIds) ||
          row.allowedLabelIds.some((id) => typeof id !== "string" || !DEFINITION_ID.test(id)) ||
          (type.kind !== "label" && type.kind !== "tag")) return null;
      allowedLabelIds = [...new Set(row.allowedLabelIds as string[])];
    }
    propertyIds.add(row.id);
    propertyKeys.add(row.key);
    properties.push({
      id: row.id,
      key: row.key,
      type: type as KnowledgeCatalogProperty["type"],
      ...(allowedLabelIds ? { allowedLabelIds } : {}),
    });
  }
  if (properties.some((property) => property.allowedLabelIds?.some((id) => !labelIds.has(id)))) return null;

  const relationshipIds = new Set<string>();
  for (const value of root.relationships) {
    const row = record(value);
    if (!row || !exactKeys(row, ["id", "name", "cardinality", "inverseName"]) ||
        !catalogText(row.id) || !DEFINITION_ID.test(row.id) || relationshipIds.has(row.id) ||
        !catalogText(row.name) ||
        (row.cardinality !== "one" && row.cardinality !== "many") ||
        (row.inverseName !== undefined && !catalogText(row.inverseName))) return null;
    relationshipIds.add(row.id);
  }
  return { properties, labels };
}

/**
 * One block-list item: `- value` indented under its key, or at the key's own
 * column (`key:` then `- value`, which YAML allows for a sequence in a
 * mapping). Unindented, the dash must be followed by whitespace or end the
 * line, so a plain key such as `-1: x` is not mistaken for an item.
 */
function blockItem(line: string): string | null {
  const item = /^\s+-\s*(.*)$/.exec(line) ?? /^-(?:\s+(.*))?$/.exec(line);
  return item ? item[1] ?? "" : null;
}

interface Entry {
  key: string;
  values: string[];
  /** A flow or block list, as opposed to a single scalar. */
  list: boolean;
}

function entries(markdown: string): Entry[] {
  return scanEntries(markdown).entries;
}

/**
 * Whether one value reads as exactly one scalar: not an inline mapping, a
 * nested list, an anchor, alias, tag or block-scalar indicator (`scalar`
 * refuses those), and no quote left open.
 */
function representable(raw: string): boolean {
  const token = stripComment(raw).trim();
  if (token === "") return true;
  const open = token[0] === '"' || token[0] === "'";
  if (open && (token.length < 2 || token.at(-1) !== token[0])) return false;
  return scalar(token) !== null;
}

/**
 * The frontmatter's entries, and whether every line of it was read as one:
 * `modelled` is false when a line was passed over (an indented line that is no
 * block-list item, such as a nested mapping or a block scalar's body, or a line
 * that is no `key: value`), or a value is not exactly one scalar
 * ({@link representable}: an inline mapping, a nested list, an anchor). Blank and
 * comment lines are fine. Only {@link frontmatterEntriesStrict} reads it.
 */
function scanEntries(markdown: string): { entries: Entry[]; modelled: boolean } {
  const lines = frontmatterLines(markdown);
  const out: Entry[] = [];
  const seen = new Set<string>();
  let modelled = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line)) {
      modelled = false;
      continue;
    }
    const match = /^("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^:]+):\s*(.*)$/.exec(line);
    if (!match) {
      modelled = false;
      continue;
    }
    const key = unquote(match[1]!.trim());
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const tail = stripComment(match[2]!.trim());
    const flow = splitFlowList(tail);
    if (flow) {
      // A flow item must be one plain or quoted scalar: `[a: b]` is a mapping, `[[x]]` a nested list.
      if (!flow.every((v) => representable(v) && !YAML_MAPPING_ITEM.test(v.trim()) && !/^[[{]/.test(v.trim()))) modelled = false;
      out.push({ key, values: flow, list: true });
      continue;
    }
    if (tail !== "") {
      if (!representable(tail)) modelled = false;
      out.push({ key, values: [tail], list: false });
      continue;
    }
    const block: string[] = [];
    while (i + 1 < lines.length) {
      const item = blockItem(lines[i + 1]!);
      if (item === null) break;
      const value = stripComment(item).trim();
      if (!representable(value) || YAML_MAPPING_ITEM.test(value) || /^-(?:\s|$)/.test(value)) modelled = false;
      block.push(value);
      i++;
    }
    out.push(block.length > 0 ? { key, values: block, list: true } : { key, values: [""], list: false });
  }
  return { entries: out, modelled };
}

export function parseKnowledgeMarkdown(
  markdown: string,
  catalog: KnowledgeCatalog | null = null,
): KnowledgeProjection {
  const projection: KnowledgeProjection = {
    documentId: null,
    properties: [],
    labels: [],
    relationships: [],
  };
  for (const entry of entries(markdown)) {
    if (entry.key === "noam_document_id") {
      const value = unquote(entry.values[0] ?? "").trim();
      projection.documentId = DOCUMENT_ID.test(value) ? value : null;
      continue;
    }
    if (entry.key === "noam_relationships") {
      for (const [order, raw] of entry.values.entries()) {
        const value = unquote(raw).trim();
        const colon = value.indexOf(":");
        if (colon <= 0) continue;
        const relationshipId = value.slice(0, colon);
        const targetDocumentId = value.slice(colon + 1);
        if (!DEFINITION_ID.test(relationshipId) || !DOCUMENT_ID.test(targetDocumentId)) continue;
        projection.relationships.push({ relationshipId, targetDocumentId, order });
      }
      continue;
    }
    if (entry.key.startsWith("noam_")) continue;
    const definition = catalog?.properties.find((property) => property.key === entry.key);
    const propertyId = definition?.id ?? entry.key;
    for (const [order, raw] of entry.values.entries()) {
      const parsed = scalar(raw);
      if (!parsed) continue;
      const declared = definition?.type.kind;
      const type = declared === "number" && typeof parsed.value === "number" ? "number"
        : declared === "checkbox" && typeof parsed.value === "boolean" ? "boolean"
        : declared === "date" && typeof parsed.value === "string" ? "date"
        : declared === "datetime" && typeof parsed.value === "string" ? "datetime"
        : declared && ["text", "url", "label", "tag", "alias"].includes(declared) ? "text"
        : parsed.type;
      projection.properties.push({
        propertyId,
        order,
        type,
        text: typeof parsed.value === "string" ? parsed.value : String(parsed.value),
        number: type === "number" && typeof parsed.value === "number" ? parsed.value : null,
        boolean: type === "boolean" && typeof parsed.value === "boolean" ? parsed.value : null,
      });
      const labelKind = declared === "label" || declared === "tag"
        ? declared
        : entry.key === "tags" ? "tag"
        : entry.key === "labels" ? "label"
        : null;
      if (labelKind && typeof parsed.value === "string") {
        const rawLabel = parsed.value.replace(/^#/, "").trim();
        if (rawLabel) {
          projection.labels.push({
            propertyId,
            label: rawLabel,
            kind: labelKind,
          });
        }
      }
    }
  }
  return projection;
}

/**
 * The first scalar value of one top-level frontmatter key as text, or null.
 * Read-only helper for callers that need a single `noam_*` key (which
 * `parseKnowledgeMarkdown` deliberately does not project), e.g. `noam_kind`.
 */
export function frontmatterText(markdown: string, key: string): string | null {
  const entry = entries(markdown).find((candidate) => candidate.key === key);
  if (!entry) return null;
  const parsed = scalar(entry.values[0] ?? "");
  if (!parsed) return null;
  const text = typeof parsed.value === "string" ? parsed.value : String(parsed.value);
  return text === "" ? null : text;
}

/** The plain YAML 1.2 core-schema null tokens serde_yaml resolves to null. */
const YAML_NULL = /^(?:~|null|Null|NULL)$/;

/**
 * Every top-level frontmatter key, RAW (no catalog mapping, `noam_*` included),
 * with its non-empty scalar values as text, list members flattened. The shape
 * the desktop's `list_property_keys` / `list_property_values` read from its own
 * frontmatter JSON; `parseKnowledgeMarkdown` is not that, because it keys rows
 * by catalog id and drops `noam_*`.
 */
export function frontmatterEntries(markdown: string): Array<{ key: string; values: string[] }> {
  return entryValues(entries(markdown));
}

/**
 * {@link frontmatterEntries}, or null when the frontmatter holds anything this
 * parser does not model (a nested mapping, a block scalar, a line that is no
 * key): for a caller that must not guess at what such a block says.
 */
export function frontmatterEntriesStrict(markdown: string): Array<{ key: string; values: string[] }> | null {
  const scan = scanEntries(markdown);
  return scan.modelled ? entryValues(scan.entries) : null;
}

function entryValues(list: Entry[]): Array<{ key: string; values: string[] }> {
  return list.map(({ key, values }) => ({
    key,
    values: values.flatMap((raw) => {
      // An UNQUOTED YAML null (`null`/`Null`/`NULL`/`~`, or empty) is not a
      // value: serde_yaml reads it as `Value::Null`, which Rust
      // `scalar_to_string` skips. The key itself still counts. A quoted
      // `"null"` / `'~'` is a string there and stays a value here.
      if (YAML_NULL.test(stripComment(raw).trim())) return [];
      const parsed = scalar(raw);
      if (!parsed) return [];
      const text = typeof parsed.value === "string" ? parsed.value.trim() : String(parsed.value);
      return text === "" ? [] : [text];
    }),
  }));
}

/** Unquoted scalars serde_yaml resolves to a bool or a number, not a string. */
const YAML_BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/;
const YAML_NUMBER =
  /^[-+]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/** A frontmatter value as the string YAML reads it, or null when YAML reads no string. */
function yamlString(raw: string): string | null {
  const token = stripComment(raw).trim();
  const quoted =
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")));
  if (!quoted && (token === "" || YAML_NULL.test(token) || YAML_BOOL.test(token) || YAML_NUMBER.test(token))) {
    return null;
  }
  const parsed = scalar(raw);
  return parsed && typeof parsed.value === "string" ? parsed.value : null;
}

/** An unquoted list item that YAML reads as a mapping: a `key:` followed by a space or the end. */
const YAML_MAPPING_ITEM = /^[^"'[{][^:]*?\s*:(?:\s|$)/;

/**
 * The raw frontmatter `tags` key read like the desktop's Rust
 * `frontmatter_tags`: each string member of a list, or one string split on
 * commas and spaces; each part trimmed, leading `#`s dropped, empty parts
 * skipped. A number, boolean, null or nested value gives no tag. Distinct per
 * note, in first-seen order, as the desktop keeps one `note_tags` row per
 * (note, tag). No knowledge-catalog mapping: only the key `tags` counts.
 */
export function frontmatterTags(markdown: string): string[] {
  const entry = entries(markdown).find((candidate) => candidate.key === "tags");
  if (!entry) return [];
  const out = new Set<string>();
  const push = (part: string) => {
    const tag = part.trim().replace(/^#+/, "");
    if (tag !== "") out.add(tag);
  };
  for (const raw of entry.values) {
    if (entry.list && YAML_MAPPING_ITEM.test(stripComment(raw).trim())) continue;
    const text = yamlString(raw);
    if (text === null) continue;
    if (entry.list) push(text);
    else for (const part of text.split(/[, ]/)) push(part);
  }
  return [...out];
}
