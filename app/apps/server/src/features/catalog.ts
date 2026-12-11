/**
 * The feature catalog: the parts of the app an admin can show or hide per
 * group (Vault settings → Features).
 *
 * FEATURES ARE VISIBILITY ONLY, NEVER AUTHORIZATION. A feature that is off
 * leaves a menu or a sidebar section out of someone's app; it never stops them
 * opening, editing or sharing anything their access allows (search, a link, an
 * MCP client and the API all keep working). Who may read or write content is
 * decided by `permissions/` alone, and nothing under `permissions/` may import
 * this module — `tests/features.test.ts` asserts that.
 *
 * Versioned: bump {@link FEATURE_CATALOG_VERSION} when an entry is added and
 * give the entry `since` = the new version. A preset saved before then does
 * not list the new feature, and the resolver decides it from `newDefault`
 * (built-ins use their own default list instead) rather than reading the
 * absence as "off".
 */
export const FEATURE_CATALOG_VERSION = 1;

export interface FeatureDef {
  id: string;
  label: string;
  description: string;
  /** Catalog version the feature first appeared in. */
  since: number;
  /** For a CUSTOM preset saved before `since`: is the feature on? */
  newDefault: boolean;
  /** May a person turn it on for themselves, until an admin says otherwise? */
  userCanOptIn: boolean;
  /**
   * Hidden for everyone until an admin picks who sees it: a workspace starts
   * with a `nobody` audience for it (`store.ts ensureFeatureDefaults`, and
   * migration 067 for workspaces made before). Like any stored audience, the
   * admin replaces it under Advanced → Who sees it.
   */
  offByDefault?: true;
}

export const FEATURE_CATALOG: readonly FeatureDef[] = [
  { id: "markdown_source_view", label: "Markdown source view", description: "Raw markdown toggle in the editor", since: 1, newDefault: true, userCanOptIn: true },
  { id: "properties_editing", label: "Properties editing", description: "Edit fields above a note", since: 1, newDefault: true, userCanOptIn: false },
  { id: "factories_section", label: "Automations section", description: "Automations and their review queue in the sidebar. Off until an admin picks who sees it", since: 1, newDefault: true, userCanOptIn: false, offByDefault: true },
  { id: "agents_section", label: "Agents section", description: "The workspace's agents in the sidebar. Off until an admin picks who sees it", since: 1, newDefault: true, userCanOptIn: false, offByDefault: true },
  { id: "sources_section", label: "Sources section", description: "Synced sources in the sidebar. Off until an admin picks who sees it", since: 1, newDefault: true, userCanOptIn: false, offByDefault: true },
  { id: "graph_view", label: "Graph view", description: "Link graph panel", since: 1, newDefault: true, userCanOptIn: true },
  { id: "personal_space", label: "Personal space (My notes)", description: "Private notes section", since: 1, newDefault: true, userCanOptIn: false },
  { id: "public_links", label: "Public links", description: "Share menu option", since: 1, newDefault: true, userCanOptIn: false },
  { id: "version_history", label: "Version history", description: "History panel on every note", since: 1, newDefault: true, userCanOptIn: false },
];

export const FEATURE_IDS: readonly string[] = FEATURE_CATALOG.map((f) => f.id);
export const OFF_BY_DEFAULT_IDS: readonly string[] = FEATURE_CATALOG.filter((f) => f.offByDefault).map((f) => f.id);
const FEATURE_SET = new Set(FEATURE_IDS);

export function isFeatureId(x: unknown): x is string {
  return typeof x === "string" && FEATURE_SET.has(x);
}

export type BuiltinPresetId = "simple" | "standard" | "power";

export interface BuiltinPreset {
  id: BuiltinPresetId;
  name: string;
  features: readonly string[];
}

/** The three built-ins, as the owner picked them (features-tab mockup). */
export const BUILTIN_PRESETS: readonly BuiltinPreset[] = [
  {
    id: "simple",
    name: "Simple",
    features: ["properties_editing", "personal_space", "version_history"],
  },
  {
    id: "standard",
    name: "Standard",
    features: [
      "markdown_source_view",
      "properties_editing",
      "sources_section",
      "graph_view",
      "personal_space",
      "version_history",
    ],
  },
  { id: "power", name: "Power", features: [...FEATURE_IDS] },
];

export const BUILTIN_IDS = new Set<string>(BUILTIN_PRESETS.map((p) => p.id));

/** People in no group get this until an admin picks another. */
export const DEFAULT_PRESET_ID: BuiltinPresetId = "standard";

export function builtinPreset(id: string): BuiltinPreset | undefined {
  return BUILTIN_PRESETS.find((p) => p.id === id);
}

/**
 * The features a stored preset turns on, with catalog entries newer than the
 * preset's `catalogVersion` filled in (built-in default list for a built-in,
 * `newDefault` for a custom one). Unknown ids — a feature since removed from
 * the catalog — are dropped.
 */
export function presetFeatureSet(p: {
  id: string;
  builtin: boolean;
  features: readonly string[];
  catalogVersion: number;
}): Set<string> {
  const out = new Set(p.features.filter((f) => FEATURE_SET.has(f)));
  const builtinDefaults = p.builtin ? new Set(builtinPreset(p.id)?.features ?? []) : null;
  for (const def of FEATURE_CATALOG) {
    if (def.since <= p.catalogVersion) continue;
    const on = builtinDefaults ? builtinDefaults.has(def.id) : def.newDefault;
    if (on) out.add(def.id);
  }
  return out;
}
