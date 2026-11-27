/**
 * Page types (migration 053): what a type is made of, kept pure.
 *
 * A type is a name and up to {@link MAX_TYPE_PROPERTIES} properties, each
 * `{ key, kind, required }`. `key` is the frontmatter key as a page writes it;
 * `kind` says what the value is; `required` marks the properties that make a
 * page that type (`match.ts`).
 *
 * Nothing here reads the database: the parsers check shape only.
 */

export const PROPERTY_KINDS = ["text", "number", "date", "checkbox", "tags", "people", "pages"] as const;
export type PropertyKind = (typeof PROPERTY_KINDS)[number];

export interface TypeProperty {
  key: string;
  kind: PropertyKind;
  required: boolean;
}

export interface TypeDef {
  /** The name trimmed and lowercased: what two spellings of one type share. */
  key: string;
  /** The name as written, and the `type` value a page of it carries. */
  name: string;
  properties: TypeProperty[];
}

export const MAX_TYPE_NAME = 40;
export const MAX_TYPE_PROPERTIES = 20;
export const MAX_PROPERTY_KEY = 40;
export const MAX_TYPES_PER_VAULT = 100;
export const MAX_TYPE_BODY_BYTES = 8 * 1024;

export class TypeValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** C0, DEL and C1 controls, bidi controls (incl. U+061C) and zero-width characters. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/;
/** Half of a surrogate pair on its own: not text, and Postgres refuses it inside jsonb. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const unsafe = (text: string): boolean => UNSAFE.test(text) || LONE_SURROGATE.test(text);

/** The stored form of a type's name: trimmed, lowercased (as `governance/verification.ts normalizeType`). */
export function typeKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * A type's name: what a page writes after `type:`. One line, 1 to 40
 * characters, and nothing YAML would read as more than a plain word or two
 * (no `:`, `#`, quotes, brackets or a leading dash), so `type: <name>` reads
 * back as that name (bar the few words YAML keeps a meaning for, like `null`
 * or `1.0`, which a page has to quote).
 */
export function parseTypeName(raw: unknown): string {
  if (typeof raw !== "string") throw new TypeValidationError("invalid_name", "A type needs a name");
  const name = raw.trim();
  if (name === "") throw new TypeValidationError("invalid_name", "A type needs a name");
  // The key too: lowercasing can make a name longer ("İ" becomes two characters).
  if (name.length > MAX_TYPE_NAME || Array.from(typeKey(name)).length > MAX_TYPE_NAME) {
    throw new TypeValidationError("invalid_name", `A type's name is ${MAX_TYPE_NAME} characters at most`);
  }
  if (unsafe(name)) throw new TypeValidationError("invalid_characters", "That name has characters that can't be used");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _&+.-]*$/u.test(name)) {
    throw new TypeValidationError("invalid_name", "A type's name is letters, numbers and spaces");
  }
  return name;
}

/** A frontmatter key a type may ask for: a plain key, never `type` itself or one of Noam's own. */
const PROPERTY_KEY = /^[A-Za-z][A-Za-z0-9 _-]*$/;

export function parseTypeProperties(raw: unknown): TypeProperty[] {
  if (!Array.isArray(raw)) throw new TypeValidationError("invalid_properties", "Properties must be a list");
  if (raw.length > MAX_TYPE_PROPERTIES) {
    throw new TypeValidationError("too_many_properties", `A type has ${MAX_TYPE_PROPERTIES} properties at most`);
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeValidationError("invalid_properties", "Each property needs a name and a kind");
    }
    const p = item as { key?: unknown; kind?: unknown; required?: unknown };
    if (typeof p.key !== "string") throw new TypeValidationError("invalid_property", "A property needs a name");
    const key = p.key.trim();
    if (key === "" || key.length > MAX_PROPERTY_KEY || !PROPERTY_KEY.test(key)) {
      throw new TypeValidationError(
        "invalid_property",
        `A property's name starts with a letter and is letters, numbers, spaces, - or _ (${MAX_PROPERTY_KEY} at most)`,
      );
    }
    const lower = key.toLowerCase();
    if (lower === "type" || lower.startsWith("noam_")) {
      throw new TypeValidationError("reserved_property", `"${key}" can't be a type's property`);
    }
    if (seen.has(lower)) throw new TypeValidationError("duplicate_property", `"${key}" is listed twice`);
    seen.add(lower);
    if (typeof p.kind !== "string" || !(PROPERTY_KINDS as readonly string[]).includes(p.kind)) {
      throw new TypeValidationError("invalid_kind", `"${key}" needs a kind: ${PROPERTY_KINDS.join(", ")}`);
    }
    if (p.required !== undefined && typeof p.required !== "boolean") {
      throw new TypeValidationError("invalid_property", `"${key}": required is true or false`);
    }
    return { key, kind: p.kind as PropertyKind, required: p.required === true };
  });
}

/** Stored rows are trusted to have passed the parser; anything that no longer does is dropped, never thrown. */
export function storedProperties(raw: unknown): TypeProperty[] {
  if (!Array.isArray(raw)) return [];
  const out: TypeProperty[] = [];
  for (const item of raw) {
    try {
      out.push(...parseTypeProperties([item]));
    } catch {
      // skip
    }
  }
  return out;
}
