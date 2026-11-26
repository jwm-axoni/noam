import type {
  FeatureAudience,
  FeatureConfig,
  FeatureConfigPatch,
  FeaturePreset,
  OrgGroup,
  ResolvedFeatures,
} from "../lib/featureTypes";

// Every decision the Features tab (picked option B: presets + an Advanced
// table) makes, kept pure. Features control what people SEE, never what they
// can open; nothing here touches access.

export interface PersonLite {
  userId: string;
  name: string;
  role: string;
}

export const isAdminRole = (role: string | null | undefined) => role === "owner" || role === "admin";

/** The presets each NON-admin member's answer starts from: their groups' presets, else the default. */
function presetsOf(config: FeatureConfig, person: PersonLite, groups: readonly OrgGroup[]): string[] {
  const ids = new Set(config.presets.map((p) => p.id));
  const mine = new Set(groups.filter((g) => g.members.includes(person.userId)).map((g) => g.id));
  const out = new Set<string>();
  for (const a of config.assignments) if (mine.has(a.groupId) && ids.has(a.presetId)) out.add(a.presetId);
  if (out.size === 0) out.add(config.defaultPresetId);
  return [...out];
}

export interface PresetCard {
  id: string;
  name: string;
  builtin: boolean;
  on: number;
  total: number;
  /** One per catalog feature, in catalog order. */
  segments: boolean[];
  groups: { id: string; name: string }[];
  people: number;
  isDefault: boolean;
  /** "41 people", "18 people + everyone else", or just "Everyone else". */
  peopleLine: string;
}

export function presetCards(config: FeatureConfig, members: readonly PersonLite[], groups: readonly OrgGroup[]): PresetCard[] {
  const catalog = config.catalog.features;
  const counts = new Map<string, number>();
  for (const m of members) {
    if (isAdminRole(m.role)) continue;
    for (const p of presetsOf(config, m, groups)) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  return config.presets.map((p) => {
    const set = new Set(p.features);
    const people = counts.get(p.id) ?? 0;
    const isDefault = p.id === config.defaultPresetId;
    // Owners and admins see every feature whatever Power holds (server
    // `powerPreset`), so no card claims them.
    const extras = [isDefault ? "everyone else" : null].filter(Boolean);
    return {
      id: p.id,
      name: p.name,
      builtin: p.builtin,
      on: catalog.filter((f) => set.has(f.id)).length,
      total: catalog.length,
      segments: catalog.map((f) => set.has(f.id)),
      groups: config.assignments
        .filter((a) => a.presetId === p.id && groupName.has(a.groupId))
        .map((a) => ({ id: a.groupId, name: groupName.get(a.groupId)! })),
      people,
      isDefault,
      peopleLine:
        people === 0 && extras.length > 0
          ? `${extras.join(" + ").replace(/^./, (c) => c.toUpperCase())}`
          : `${people === 1 ? "1 person" : `${people} people`}${extras.length ? ` + ${extras.join(" + ")}` : ""}`,
    };
  });
}

/** "Used by Sales, HR · 41 people" for the edit bar. */
export function usedByLine(card: PresetCard): string {
  const who = [...card.groups.map((g) => g.name), card.isDefault ? "people in no group" : null].filter(Boolean);
  const people = card.people === 1 ? "1 person" : `${card.people} people`;
  return who.length > 0 ? `Used by ${who.join(", ")} · ${people}` : "Not used by any group yet";
}

const presetsSection = (presets: readonly FeaturePreset[]) =>
  presets.map((p) => ({ id: p.id, name: p.name, features: [...p.features] }));

/** Turn one feature on or off in one preset. The server takes the full list. */
export function toggleFeature(config: FeatureConfig, presetId: string, featureId: string, on: boolean): FeatureConfigPatch {
  return {
    presets: config.presets.map((p) => {
      if (p.id !== presetId) return { id: p.id, name: p.name, features: [...p.features] };
      const rest = p.features.filter((f) => f !== featureId);
      return { id: p.id, name: p.name, features: on ? [...rest, featureId] : rest };
    }),
  };
}

export const MAX_PRESET_NAME = 64;

/** `base`, or `base 2`, `base 3`…, cut so the result (suffix included) fits the server's limit. */
function uniqueName(config: FeatureConfig, base: string): string {
  const taken = new Set(config.presets.map((p) => p.name.toLowerCase()));
  const fit = (stem: string, suffix: string) => Array.from(stem).slice(0, MAX_PRESET_NAME - suffix.length).join("").trimEnd() + suffix;
  if (!taken.has(fit(base, "").toLowerCase())) return fit(base, "");
  for (let n = 2; ; n++) {
    const name = fit(base, ` ${n}`);
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/** A new custom preset copied from `fromId` (or from Simple). */
export function addPreset(
  config: FeatureConfig,
  newId: string,
  fromId: string | null,
): { patch: FeatureConfigPatch; id: string; name: string } {
  const from = config.presets.find((p) => p.id === fromId) ?? config.presets.find((p) => p.id === "simple");
  const name = uniqueName(config, fromId && from ? `Copy of ${from.name}` : "New preset");
  return {
    patch: { presets: [...presetsSection(config.presets), { id: newId, name, features: [...(from?.features ?? [])] }] },
    id: newId,
    name,
  };
}

export function renamePreset(
  config: FeatureConfig,
  presetId: string,
  raw: string,
): { ok: true; patch: FeatureConfigPatch } | { ok: false; message: string } {
  const name = raw.trim();
  if (!name) return { ok: false, message: "Give the preset a name." };
  if (Array.from(name).length > MAX_PRESET_NAME) return { ok: false, message: `Keep the name to ${MAX_PRESET_NAME} characters.` };
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return { ok: false, message: "Use a single line of plain text." };
  if (config.presets.some((p) => p.id !== presetId && p.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, message: `Another preset is already called "${name}".` };
  }
  return {
    ok: true,
    patch: { presets: config.presets.map((p) => ({ id: p.id, name: p.id === presetId ? name : p.name, features: [...p.features] })) },
  };
}

/** Delete a custom preset (its group assignments go with it, server side). */
export function deletePreset(
  config: FeatureConfig,
  presetId: string,
): { ok: true; patch: FeatureConfigPatch } | { ok: false; message: string } {
  const p = config.presets.find((x) => x.id === presetId);
  if (!p || p.builtin) return { ok: false, message: "Built-in presets can't be deleted." };
  if (config.defaultPresetId === presetId) {
    return { ok: false, message: "People in no group get this preset. Pick another for them first." };
  }
  return { ok: true, patch: { presets: presetsSection(config.presets.filter((x) => x.id !== presetId)) } };
}

/**
 * Give `presetId` exactly these groups. A group has one preset, so a group
 * picked here moves off whatever preset it had.
 */
export function assignGroups(config: FeatureConfig, presetId: string, groupIds: readonly string[]): FeatureConfigPatch {
  const want = new Set(groupIds);
  const kept = config.assignments.filter((a) => a.presetId !== presetId && !want.has(a.groupId));
  return { assignments: [...kept, ...[...want].map((groupId) => ({ groupId, presetId }))] };
}

// ---- Advanced: who sees each feature, and self-service ---------------------

export type AudienceChoice = "presets" | FeatureAudience;

export const AUDIENCE_OPTIONS: { value: AudienceChoice; label: string; hint: string }[] = [
  { value: "presets", label: "Set by presets", hint: "Each person's presets decide" },
  { value: "everyone", label: "Everyone", hint: "All members, guests included" },
  { value: "groups", label: "Selected groups", hint: "Pick one or more groups" },
  { value: "admins_only", label: "Admins only", hint: "Owners and admins" },
  { value: "nobody", label: "Nobody", hint: "Hidden for everyone, admins too" },
];

export interface AdvancedRow {
  id: string;
  label: string;
  description: string;
  audience: AudienceChoice;
  groupIds: string[];
  userCanOptIn: boolean;
}

export function advancedRows(config: FeatureConfig): AdvancedRow[] {
  const aud = new Map(config.audiences.map((a) => [a.feature, a]));
  const opt = new Map(config.optInPolicy.map((o) => [o.feature, o.userCanOptIn]));
  return config.catalog.features.map((f) => ({
    id: f.id,
    label: f.label,
    description: f.description,
    audience: aud.get(f.id)?.audience ?? "presets",
    groupIds: aud.get(f.id)?.groupIds ?? [],
    userCanOptIn: opt.get(f.id) ?? false,
  }));
}

/** "4 limited": features whose audience is set over the presets. */
export const limitedCount = (config: FeatureConfig) => config.audiences.length;

/**
 * Set one feature's audience; "presets" removes the row. `groups` with no
 * group picked yet is not sent (the server refuses it): the caller keeps the
 * choice on screen until a group is picked.
 */
export function setAudience(
  config: FeatureConfig,
  feature: string,
  audience: AudienceChoice,
  groupIds: readonly string[] = [],
): FeatureConfigPatch | null {
  if (audience === "groups" && groupIds.length === 0) return null;
  const rest = config.audiences.filter((a) => a.feature !== feature).map((a) => ({ ...a, groupIds: [...a.groupIds] }));
  if (audience === "presets") return { audiences: rest };
  return { audiences: [...rest, { feature, audience, groupIds: audience === "groups" ? [...new Set(groupIds)] : [] }] };
}

export const setOptIn = (feature: string, userCanOptIn: boolean): FeatureConfigPatch => ({
  optInPolicy: [{ feature, userCanOptIn }],
});

// ---- Personal overrides ----------------------------------------------------

export function overrideRows(config: FeatureConfig, members: readonly PersonLite[]) {
  const name = new Map(members.map((m) => [m.userId, m.name]));
  const label = new Map(config.catalog.features.map((f) => [f.id, f.label]));
  return config.userOverrides.map((o) => ({
    userId: o.userId,
    name: name.get(o.userId) ?? "Someone who left",
    feature: label.get(o.feature) ?? o.feature,
    enabled: o.enabled,
  }));
}

// ---- Preview as ------------------------------------------------------------

/** The sidebar sections a person's features leave in their app. */
export function previewSections(r: ResolvedFeatures): { pages: string[]; sections: string[] } {
  const on = new Set(r.enabled);
  const sections = [
    on.has("personal_space") ? "My notes" : null,
    "Teams",
    on.has("factories_section") ? "Automations" : null,
    on.has("agents_section") ? "Agents" : null,
    on.has("sources_section") ? "Sources" : null,
  ].filter((x): x is string => x !== null);
  return { pages: ["Search", "Home", "Needs review"], sections };
}

/** Why each hidden feature is hidden, in a few words. */
export function missingRows(r: ResolvedFeatures, groups: readonly OrgGroup[]): { label: string; why: string }[] {
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  return r.features
    .filter((f) => !f.enabled)
    .map((f) => {
      const reason = f.reason;
      let why: string;
      switch (reason.source) {
        case "preset":
          why = reason.presets.map((p) => p.name).join(", ") || "Presets";
          break;
        case "audience":
          why =
            reason.audience === "admins_only"
              ? "Admins only"
              : reason.audience === "nobody"
                ? "Hidden for everyone"
                : reason.groupIds.map((g) => groupName.get(g) ?? "a group").join(", ");
          break;
        case "user_override":
          why = "Personal override";
          break;
        case "user_opt_out":
          why = "Turned off by them";
          break;
        default:
          why = "";
      }
      return { label: f.label, why };
    });
}

/** "Sales · Simple" under a person's name in the picker. */
export function previewSubtitle(r: ResolvedFeatures, groups: readonly OrgGroup[]): string {
  if (isAdminRole(r.role)) return `${r.role === "owner" ? "Owner" : "Admin"} · everything`;
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const via = [...new Set(r.presets.flatMap((p) => p.groupIds))].map((g) => groupName.get(g)).filter(Boolean);
  const presets = r.presets.map((p) => p.name).join(" + ");
  return via.length > 0 ? `${via.join(", ")} · ${presets}` : `No group · ${presets}`;
}

// ---- Errors ----------------------------------------------------------------

export function featureErrorText(e: unknown): string {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status: unknown }).status : null;
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? String((body as { code: unknown }).code) : null;
  const error = typeof body === "object" && body !== null && "error" in body ? String((body as { error: unknown }).error) : null;
  if (status === 403) return "Only workspace owners and admins can change features.";
  switch (code) {
    case "duplicate_name":
      return error ?? "Another preset already has that name.";
    case "invalid_name":
      return `Preset names are 1–${MAX_PRESET_NAME} characters of plain text.`;
    case "default_preset_deleted":
      return "People in no group get this preset. Pick another for them first.";
    case "builtin_preset_required":
      return "Built-in presets can't be deleted.";
    case "unknown_group":
      return "One of those groups was just deleted. Reload and try again.";
    case "unknown_preset":
      return "That preset was just deleted. Reload and try again.";
    case "unknown_user":
      return "That person isn't a member any more.";
    case "too_many":
      return "That's more than a workspace can hold. Remove some presets first.";
  }
  return e instanceof Error && e.message ? e.message : "Couldn't save. Try again.";
}
