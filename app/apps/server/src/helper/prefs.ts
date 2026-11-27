import { pool } from "../db/pool.js";
import { effectivePermission } from "../permissions/resolver.js";

/**
 * Your helper (migration 050): how a person's Ask mascot looks and talks.
 *
 * One row per USER (`user_helper_prefs`), not per org: the settings follow
 * the person to every workspace and device. They are cosmetic and stylistic
 * only. Nothing here is an access decision: the Ask reads a "Your own" style
 * page through the MCP read layer as the asker, every time
 * (`ask/service.ts`), so a stored `instructionsDocId` grants nothing.
 */

export const HELPER_COLORS = ["theme", "violet", "sea", "terracotta", "moss", "sunny", "graphite"] as const;
export const HELPER_ACCESSORIES = ["none", "beanie", "headphones", "glasses", "party", "sprout", "crown", "bow"] as const;
export const HELPER_TONES = ["friendly", "brief", "analyst", "custom"] as const;

export type HelperColor = (typeof HELPER_COLORS)[number];
export type HelperAccessory = (typeof HELPER_ACCESSORIES)[number];
export type HelperTone = (typeof HELPER_TONES)[number];

export const HELPER_NAME_MAX = 24;
export const HELPER_INSTRUCTIONS_MAX = 1000;
export const HELPER_DOC_ID_MAX = 200;
/** A PUT body over this is 413 (the stored row is far smaller). */
export const MAX_HELPER_BODY_BYTES = 8 * 1024;

export interface HelperPrefs {
  name: string;
  color: HelperColor;
  accessory: HelperAccessory;
  tone: HelperTone;
  /** "Your own", typed. Kept when the tone is a preset, so switching back finds it. */
  customInstructions: string | null;
  /** "Your own", from a page. When set it wins over the typed text. */
  instructionsDocId: string | null;
}

export const DEFAULT_HELPER_PREFS: HelperPrefs = Object.freeze({
  name: "Peekaboo",
  color: "theme",
  accessory: "none",
  tone: "friendly",
  customInstructions: null,
  instructionsDocId: null,
}) as HelperPrefs;

export class HelperValidationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const bad = (message: string, code = "invalid_field"): never => {
  throw new HelperValidationError(message, code);
};

/** C0 controls (tab and newline are allowed only where `multiline`), DEL and the C1 controls. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const CONTROL_ONE_LINE = /[\u0000-\u001f\u007f-\u009f]/;
/**
 * Bidi controls: the Arabic letter mark (U+061C), the implicit marks
 * (U+200E/F), embeddings and overrides (U+202A-E) and isolates (U+2066-9).
 */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** Zero-width spaces/joiners (U+200B-D), the word joiner (U+2060) and the BOM (U+FEFF): invisible in a one-line name. */
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/;

const KNOWN = ["name", "color", "accessory", "tone", "customInstructions", "instructionsDocId"];
/** Fields a client may send back verbatim from a GET; dropped, never trusted. */
const ECHOED = ["updatedAt", "instructionsPage"];

/**
 * Validate a PUT body strictly. PUT replaces the whole row, so every field
 * but the two optional instruction sources is required.
 */
export function parseHelperPrefs(body: unknown): HelperPrefs {
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("Expected a JSON object", "invalid_body");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (!KNOWN.includes(k) && !ECHOED.includes(k)) bad(`${k} is not a known field`, "unknown_field");
  }
  for (const k of ["name", "color", "accessory", "tone"]) {
    if (!(k in b)) bad(`${k} is required (PUT replaces your helper in full)`, "missing_field");
  }

  if (typeof b.name !== "string") bad("name must be a string");
  const name = (b.name as string).trim();
  if (name.length === 0) bad("Give your helper a name", "name_required");
  if ([...name].length > HELPER_NAME_MAX) bad(`name must be at most ${HELPER_NAME_MAX} characters`, "too_long");
  if (CONTROL_ONE_LINE.test(name)) bad("name contains control characters", "invalid_characters");
  if (BIDI.test(name) || ZERO_WIDTH.test(name)) bad("name contains invisible formatting characters", "invalid_characters");

  if (!(HELPER_COLORS as readonly unknown[]).includes(b.color)) bad(`color must be one of ${HELPER_COLORS.join(", ")}`, "invalid_color");
  if (!(HELPER_ACCESSORIES as readonly unknown[]).includes(b.accessory)) {
    bad(`accessory must be one of ${HELPER_ACCESSORIES.join(", ")}`, "invalid_accessory");
  }
  if (!(HELPER_TONES as readonly unknown[]).includes(b.tone)) bad(`tone must be one of ${HELPER_TONES.join(", ")}`, "invalid_tone");

  let customInstructions: string | null = null;
  if (b.customInstructions !== undefined && b.customInstructions !== null) {
    if (typeof b.customInstructions !== "string") bad("customInstructions must be a string or null");
    const t = (b.customInstructions as string).trim();
    if (t.length > HELPER_INSTRUCTIONS_MAX) {
      bad(`customInstructions must be at most ${HELPER_INSTRUCTIONS_MAX} characters`, "too_long");
    }
    if (CONTROL.test(t)) bad("customInstructions contains control characters", "invalid_characters");
    if (BIDI.test(t)) bad("customInstructions contains bidirectional control characters", "invalid_characters");
    customInstructions = t.length ? t : null;
  }

  let instructionsDocId: string | null = null;
  if (b.instructionsDocId !== undefined && b.instructionsDocId !== null) {
    if (typeof b.instructionsDocId !== "string" || !b.instructionsDocId) bad("instructionsDocId must be a page id or null");
    const id = b.instructionsDocId as string;
    if (id.length > HELPER_DOC_ID_MAX || CONTROL_ONE_LINE.test(id) || /\s/.test(id)) {
      bad("instructionsDocId must be a page id", "invalid_doc_id");
    }
    instructionsDocId = id;
  }

  return {
    name,
    color: b.color as HelperColor,
    accessory: b.accessory as HelperAccessory,
    tone: b.tone as HelperTone,
    customInstructions,
    instructionsDocId,
  };
}

/** A stored row as prefs, every field re-checked (a row is never trusted to still be valid). */
function fromRow(raw: unknown): HelperPrefs {
  try {
    return parseHelperPrefs(raw);
  } catch {
    return { ...DEFAULT_HELPER_PREFS };
  }
}

/** The caller's prefs, or the defaults when they never saved any. */
export async function readHelperPrefs(userId: string): Promise<{ prefs: HelperPrefs; updatedAt: Date | null }> {
  const { rows } = await pool.query<{ prefs: unknown; updated_at: Date }>(
    "SELECT prefs, updated_at FROM user_helper_prefs WHERE user_id = $1",
    [userId],
  );
  if (!rows[0]) return { prefs: { ...DEFAULT_HELPER_PREFS }, updatedAt: null };
  return { prefs: fromRow(rows[0].prefs), updatedAt: rows[0].updated_at };
}

export async function writeHelperPrefs(userId: string, prefs: HelperPrefs): Promise<Date> {
  const { rows } = await pool.query<{ updated_at: Date }>(
    `INSERT INTO user_helper_prefs (user_id, prefs, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()
     RETURNING updated_at`,
    [userId, JSON.stringify(prefs)],
  );
  return rows[0].updated_at;
}

/**
 * The style page as THIS person may see it right now: its name and place when
 * they can read it, else only `restricted` (deleted, moved out of their reach,
 * another person's id). Metadata only, never the text.
 */
export async function describeInstructionsPage(
  userId: string,
  docId: string | null,
): Promise<{ docId: string; restricted: false; title: string; relPath: string; vaultId: string } | { docId: string; restricted: true } | null> {
  if (!docId) return null;
  const { rows } = await pool.query<{ rel_path: string; title: string | null; vault_id: string }>(
    "SELECT rel_path, title, vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
    [docId],
  );
  const row = rows[0];
  if (!row || (await effectivePermission(userId, docId)) === "none") return { docId, restricted: true };
  const stem = row.rel_path.split("/").pop()!.replace(/\.md$/i, "");
  return { docId, restricted: false, title: row.title ?? stem, relPath: row.rel_path, vaultId: row.vault_id };
}

// ── what the Ask sends ───────────────────────────────────────────────────────

/** The preset tones, as the style element states them. */
export const TONE_INSTRUCTIONS: Record<Exclude<HelperTone, "custom">, string> = {
  friendly: "Friendly: warm and a little chatty, plain words, a short friendly opening line is fine.",
  brief: "To the point: short, plain answers. Lead with the answer, no preamble, no filler.",
  analyst: "Analyst: structured answers with headings or bullet points, and name the source note for every claim.",
};

/** The style text a "Your own" page may contribute, at most. */
export const STYLE_PAGE_MAX_CHARS = 2000;
