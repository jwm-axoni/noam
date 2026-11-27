/**
 * Saved filters (migration 052): the rules a filter is made of, kept pure.
 *
 * A filter is a name and 1 to {@link MAX_FILTER_RULES} rules; a page must meet
 * every rule. A rule is `{ field, op, value }`:
 *
 *   type     is | is_not   a frontmatter `type` value, as `/types` lists it
 *   team     is | is_not   a group id: the team a list row names for the page
 *   tag      is | is_not   a frontmatter tag, any case
 *   status   is | is_not   needs_review | stale | draft | approved (a row's status)
 *   owner    is | is_not   a user id, or "me" for the filter's owner
 *   updated  within        7d | 30d | 90d
 *
 * Nothing here reads the database: {@link parseFilterRules} checks shape only.
 * Whether a team or a person is one the caller may name is `apply.ts`'s job.
 */

export const FILTER_FIELDS = ["type", "team", "tag", "status", "owner", "updated"] as const;
export type FilterField = (typeof FILTER_FIELDS)[number];
export type FilterOp = "is" | "is_not" | "within";

export const FILTER_STATUSES = ["needs_review", "stale", "draft", "approved"] as const;
export type FilterStatus = (typeof FILTER_STATUSES)[number];

export const FILTER_WINDOWS = ["7d", "30d", "90d"] as const;
export type FilterWindow = (typeof FILTER_WINDOWS)[number];
export const WINDOW_DAYS: Record<FilterWindow, number> = { "7d": 7, "30d": 30, "90d": 90 };

export interface FilterRule {
  field: FilterField;
  op: FilterOp;
  value: string;
}

export const MAX_FILTER_RULES = 8;
export const MAX_FILTER_NAME = 60;
export const MAX_FILTER_VALUE = 200;
export const MAX_FILTERS_PER_PERSON = 50;
export const MAX_FILTER_BODY_BYTES = 8 * 1024;

/** The value that means "whoever owns this filter" in an owner rule. */
export const OWNER_ME = "me";

export class FilterValidationError extends Error {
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

export function parseFilterName(raw: unknown): string {
  if (typeof raw !== "string") throw new FilterValidationError("invalid_name", "A filter needs a name");
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "") throw new FilterValidationError("invalid_name", "A filter needs a name");
  if (Array.from(name).length > MAX_FILTER_NAME) {
    throw new FilterValidationError("invalid_name", `A filter's name can be ${MAX_FILTER_NAME} characters at most`);
  }
  if (unsafe(name)) throw new FilterValidationError("invalid_characters", "That name has characters that cannot be shown");
  return name;
}

const OPS: Record<FilterField, readonly FilterOp[]> = {
  type: ["is", "is_not"],
  team: ["is", "is_not"],
  tag: ["is", "is_not"],
  status: ["is", "is_not"],
  owner: ["is", "is_not"],
  updated: ["within"],
};

/** Shape only: known fields, an op that field takes, a value of the right kind. Duplicates are dropped. */
export function parseFilterRules(raw: unknown): FilterRule[] {
  if (!Array.isArray(raw)) throw new FilterValidationError("invalid_rules", "rules must be a list");
  if (raw.length === 0) throw new FilterValidationError("no_rules", "A filter needs at least one rule");
  if (raw.length > MAX_FILTER_RULES) {
    throw new FilterValidationError("too_many_rules", `A filter can have ${MAX_FILTER_RULES} rules at most`);
  }
  const out: FilterRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new FilterValidationError("invalid_rules", "Each rule is an object with field, op and value");
    }
    const r = item as Record<string, unknown>;
    const field = r.field as FilterField;
    if (typeof field !== "string" || !FILTER_FIELDS.includes(field)) {
      throw new FilterValidationError("invalid_field", `field must be one of ${FILTER_FIELDS.join(", ")}`);
    }
    const op = (r.op ?? OPS[field][0]) as FilterOp;
    if (typeof op !== "string" || !OPS[field].includes(op)) {
      throw new FilterValidationError("invalid_op", `op for ${field} must be one of ${OPS[field].join(", ")}`);
    }
    if (typeof r.value !== "string") throw new FilterValidationError("invalid_value", `${field} needs a value`);
    const value = r.value.trim();
    if (value === "" || value.length > MAX_FILTER_VALUE || unsafe(value)) {
      throw new FilterValidationError("invalid_value", `That value for ${field} is empty, too long or cannot be shown`);
    }
    if (field === "status" && !FILTER_STATUSES.includes(value as FilterStatus)) {
      throw new FilterValidationError("invalid_value", `status must be one of ${FILTER_STATUSES.join(", ")}`);
    }
    if (field === "updated" && !FILTER_WINDOWS.includes(value as FilterWindow)) {
      throw new FilterValidationError("invalid_value", `updated must be one of ${FILTER_WINDOWS.join(", ")}`);
    }
    if (!out.some((o) => o.field === field && o.op === op && o.value === value)) out.push({ field, op, value });
  }
  return out;
}

/** Rules read back from storage: anything that no longer parses is dropped rather than failing the read. */
export function storedRules(raw: unknown): FilterRule[] {
  if (!Array.isArray(raw)) return [];
  const out: FilterRule[] = [];
  for (const item of raw) {
    try {
      out.push(...parseFilterRules([item]));
    } catch {
      // A rule written by a newer version: leave it out.
    }
  }
  return out.slice(0, MAX_FILTER_RULES);
}

/**
 * The status a list row shows, from the server's two facts (the web's
 * `sidebarModel.ts itemPill`, so a filter and the row it lists agree): the
 * review state wins over approval.
 */
export function rowStatus(freshness: string | null, approval: "approved" | "draft" | "none"): FilterStatus | null {
  if (freshness === "stale") return "stale";
  if (freshness === "overdue" || freshness === "due" || freshness === "unapproved") return "needs_review";
  if (approval === "approved") return "approved";
  if (approval === "draft") return "draft";
  return null;
}

const FIELD_WORDS: Record<FilterField, string> = {
  type: "Type",
  team: "Team",
  tag: "Tag",
  status: "Status",
  owner: "Owner",
  updated: "Updated",
};
const STATUS_WORDS: Record<FilterStatus, string> = {
  needs_review: "Needs review",
  stale: "Stale",
  draft: "Draft",
  approved: "Approved",
};

/** A rule in plain words ("Type is Policy"); `label` is the team's or person's name when the value is an id. */
export function describeRule(rule: FilterRule, label: string | null = null): string {
  const field = FIELD_WORDS[rule.field];
  if (rule.field === "updated") return `${field} in the last ${WINDOW_DAYS[rule.value as FilterWindow]} days`;
  const op = rule.op === "is_not" ? "is not" : "is";
  const value =
    rule.field === "status"
      ? STATUS_WORDS[rule.value as FilterStatus]
      : rule.field === "team"
        ? (label ?? "a team that is gone")
        : rule.field === "owner"
          ? rule.value === OWNER_ME
            ? "me"
            : (label ?? "someone who left")
          : rule.value;
  return `${field} ${op} ${value}`;
}
