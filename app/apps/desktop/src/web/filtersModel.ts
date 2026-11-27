import type { FilterField, FilterOp, FilterOptions, FilterRule, SavedFilter } from "../lib/sidebarTypes";

// Saved filters (picked option C "New filter window" + option C "Inside the
// View menu", mockups + parity list in docs/design/filters/): a person's own
// named lists of pages, drawn as the sidebar's Filters group. Every decision
// the New filter window, the sidebar rows and the View menu's Filter part make
// is here, kept pure. The server stores the rules and decides which pages
// match (`GET …/notes-list?filterId=`); nothing here does.

export const FILTER_NAME_MAX = 60;
export const FILTER_RULES_MAX = 8;
/** An owner rule's value for "whoever this filter belongs to". */
export const OWNER_ME = "me";

export const FILTER_FIELDS: { value: FilterField; label: string }[] = [
  { value: "type", label: "Type" },
  { value: "team", label: "Team" },
  { value: "tag", label: "Tag" },
  { value: "status", label: "Status" },
  { value: "owner", label: "Owner" },
  { value: "updated", label: "Updated" },
];

/** A row's status, in the words the list's "Group by Status" uses. */
export const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: "needs_review", label: "Needs review" },
  { value: "stale", label: "Stale" },
  { value: "draft", label: "Draft" },
  { value: "approved", label: "Approved" },
];

export const WINDOW_OPTIONS: { value: string; label: string }[] = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
];

type Option = { value: string; label: string };

/** One row of the window. `key` is its React key; `value` "" means nothing can be picked yet. */
export interface DraftRule {
  key: number;
  field: FilterField;
  op: FilterOp;
  value: string;
  /** The name a stored rule came with, so a team or person no longer offered still reads right. */
  label?: string | null;
}

export interface FilterDraft {
  /** null for a new filter. */
  id: string | null;
  name: string;
  rules: DraftRule[];
}

export function opOptions(field: FilterField): { value: FilterOp; label: string }[] {
  return field === "updated"
    ? [{ value: "within", label: "in the last" }]
    : [
        { value: "is", label: "is" },
        { value: "is_not", label: "is not" },
      ];
}

/** What a field can be compared with here: fixed lists, or what this person's pages carry. */
/** A type as a person reads it: "policy" is shown as "Policy" (the value itself is never changed). */
function typeName(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function offered(field: FilterField, options: FilterOptions): Option[] {
  switch (field) {
    case "type":
      return options.types.map((t) => ({ value: t, label: typeName(t) }));
    case "tag":
      return options.tags.map((t) => ({ value: t, label: t }));
    case "team":
      return options.teams.map((t) => ({ value: t.id, label: t.name }));
    case "owner":
      return [{ value: OWNER_ME, label: "Me" }, ...options.owners.map((o) => ({ value: o.id, label: o.name }))];
    case "status":
      return STATUS_OPTIONS;
    case "updated":
      return WINDOW_OPTIONS;
  }
}

/** The name of a value nobody offers any more (a team that was deleted, a tag no page carries now). */
function goneLabel(rule: Pick<DraftRule, "field" | "value" | "label">): string {
  if (rule.field === "team") return rule.label ?? "A team that is gone";
  if (rule.field === "owner") return rule.label ?? "Someone who left";
  return rule.field === "type" ? typeName(rule.value) : rule.value;
}

/**
 * The value picker of one rule. A stored rule's own value is always listed,
 * even when nothing offers it any more, so opening a filter never changes it.
 */
export function valueOptions(rule: Pick<DraftRule, "field" | "value" | "label">, options: FilterOptions): Option[] {
  const list = offered(rule.field, options);
  if (rule.value === "" || list.some((o) => o.value === rule.value)) return list;
  return [...list, { value: rule.value, label: goneLabel(rule) }];
}

/** A field this person can make a rule about: one with something to pick. */
export function fieldHasValues(field: FilterField, options: FilterOptions): boolean {
  return offered(field, options).length > 0;
}

function ruleFor(field: FilterField, options: FilterOptions, key: number): DraftRule {
  return { key, field, op: opOptions(field)[0].value, value: offered(field, options)[0]?.value ?? "" };
}

/** Picking another field starts that rule over: its first op and its first value. */
export function withField(rule: DraftRule, field: FilterField, options: FilterOptions): DraftRule {
  return field === rule.field ? rule : ruleFor(field, options, rule.key);
}

/**
 * "+ Add a rule": the first field no rule uses yet that has something to pick
 * (Type, then Team, Tag, Status…), so three clicks build the usual filter.
 */
export function addRule(rules: readonly DraftRule[], options: FilterOptions): DraftRule[] {
  if (rules.length >= FILTER_RULES_MAX) return [...rules];
  const used = new Set(rules.map((r) => r.field));
  const free = FILTER_FIELDS.map((f) => f.value).filter((f) => fieldHasValues(f, options));
  const field = free.find((f) => !used.has(f)) ?? free[0] ?? "status";
  const key = rules.reduce((m, r) => Math.max(m, r.key), 0) + 1;
  return [...rules, ruleFor(field, options, key)];
}

/** The window's starting point: a stored filter as it is, or a new one with one rule. */
export function draftOf(filter: SavedFilter | null, options: FilterOptions): FilterDraft {
  if (!filter) return { id: null, name: "", rules: addRule([], options) };
  return {
    id: filter.id,
    name: filter.name,
    rules: filter.rules.map((r, i) => ({ key: i + 1, field: r.field, op: r.op, value: r.value, label: r.label ?? null })),
  };
}

/** The rules as the server takes them; a row with nothing picked is left out. */
export function wireRules(rules: readonly DraftRule[]): Pick<FilterRule, "field" | "op" | "value">[] {
  return rules.filter((r) => r.value !== "").map(({ field, op, value }) => ({ field, op, value }));
}

/** Why this name cannot be saved, in plain words; null when it can. */
export function filterNameProblem(typed: string, taken: readonly string[], current: string | null = null): string | null {
  const name = typed.trim();
  if (name === "") return "Give the filter a name.";
  if (Array.from(name).length > FILTER_NAME_MAX) return `A name can be ${FILTER_NAME_MAX} characters at most.`;
  const lower = name.toLowerCase();
  if (lower !== current?.trim().toLowerCase() && taken.some((t) => t.trim().toLowerCase() === lower)) {
    return "You already have a filter with that name.";
  }
  return null;
}

/** Save is on once there is a name and every row says something. */
export function canSaveFilter(draft: FilterDraft): boolean {
  return draft.name.trim() !== "" && draft.rules.length > 0 && draft.rules.every((r) => r.value !== "");
}

/** "3 pages match" under the rules; empty until the count is known. */
export function matchLine(total: number | null): string {
  if (total === null) return "";
  if (total === 0) return "No pages match";
  return total === 1 ? "1 page matches" : `${total.toLocaleString("en-US")} pages match`;
}

/**
 * A stored rule as the View menu reads it out: the quiet lead ("Type is") and
 * the value that stands out ("Policy").
 */
export function ruleLine(rule: FilterRule): { lead: string; value: string } {
  const field = FILTER_FIELDS.find((f) => f.value === rule.field)?.label ?? rule.field;
  const op = opOptions(rule.field).find((o) => o.value === rule.op)?.label ?? "is";
  const fixed = rule.field === "status" ? STATUS_OPTIONS : rule.field === "updated" ? WINDOW_OPTIONS : null;
  const value = fixed
    ? (fixed.find((o) => o.value === rule.value)?.label ?? rule.value)
    : rule.field === "owner" && rule.value === OWNER_ME
      ? "me"
      : rule.field === "team" || rule.field === "owner"
        ? (rule.label ?? goneLabel(rule).replace(/^[A-Z]/, (c) => c.toLowerCase()))
        : rule.field === "type"
          ? typeName(rule.value)
          : rule.value;
  return { lead: `${field} ${op}`, value };
}

type Refusal = { status?: number; body?: { code?: string } } | null | undefined;

/** A refused save or delete, in plain words. The server's `code` decides, never its wording. */
export function filterError(action: "save" | "delete" | "load", error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (code === "name_taken") return "You already have a filter with that name.";
  if (code === "too_many_filters") return "You have saved as many filters as you can. Delete one first.";
  if (code === "unknown_team") return "One of these teams is no longer one your pages belong to. Pick another.";
  if (code === "unknown_person") return "One of these people no longer owns a page you can open. Pick another.";
  if (code === "filter_not_found" || e?.status === 404) return "This filter is no longer there.";
  if (code === "invalid_name" || code === "invalid_characters") return "That name can't be used. Try another.";
  if (action === "load") return "Couldn't load what you can filter by. Try again.";
  return action === "save" ? "Couldn't save the filter. Try again." : "Couldn't delete the filter. Try again.";
}
