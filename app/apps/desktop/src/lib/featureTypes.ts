// Feature presets (server `features/`, migration 037). Features are what a
// person SEES, never what they can open: the server's permission checks never
// read them, and nothing here should either.

export type FeatureAudience = "everyone" | "groups" | "admins_only" | "nobody";

export interface FeatureDef {
  id: string;
  label: string;
  description: string;
}

export interface FeaturePreset {
  id: string;
  name: string;
  builtin: boolean;
  features: string[];
  catalogVersion: number;
}

export interface FeatureConfig {
  catalog: { version: number; features: FeatureDef[] };
  presets: FeaturePreset[];
  defaultPresetId: string;
  assignments: { groupId: string; presetId: string }[];
  audiences: { feature: string; audience: FeatureAudience; groupIds: string[] }[];
  userOverrides: { userId: string; feature: string; enabled: boolean }[];
  optInPolicy: { feature: string; userCanOptIn: boolean }[];
}

/** A PUT replaces only the sections it names. */
export interface FeatureConfigPatch {
  presets?: { id: string; name: string; features: string[] }[];
  resetPresets?: string[];
  defaultPresetId?: string;
  assignments?: { groupId: string; presetId: string }[];
  audiences?: { feature: string; audience: FeatureAudience; groupIds: string[] }[];
  userOverrides?: { userId: string; feature: string; enabled: boolean }[];
  optInPolicy?: { feature: string; userCanOptIn: boolean }[];
}

export type FeatureReason =
  | { source: "user_opt_in" }
  | { source: "user_opt_out" }
  | { source: "user_override" }
  | { source: "audience"; audience: FeatureAudience; groupIds: string[] }
  | { source: "admin" }
  | { source: "preset"; presets: { id: string; name: string }[] };

export interface ResolvedFeatures {
  userId: string;
  role: string;
  presets: { id: string; name: string; via: "admin" | "group" | "default"; groupIds: string[] }[];
  features: { id: string; label: string; enabled: boolean; reason: FeatureReason }[];
  enabled: string[];
}

export interface OrgGroup {
  id: string;
  name: string;
  kind: "group" | "department";
  members: string[];
  /** The SCIM `externalId` when the identity provider made it, else null. */
  externalId?: string | null;
  /** A department's stewards (user ids); always empty for a group. */
  stewards?: string[];
}

/** Where a fix came from: an admin's, the directory's, or nothing derived. */
export type PlacementSource = "admin" | "directory" | null;

/** `GET/PUT /api/orgs/:orgId/groups/:groupId/placement` (owner/admin): a team's Part of and Lead. */
export interface GroupPlacement {
  groupId: string;
  name: string;
  parent: {
    current: { groupId: string; name: string | null } | null;
    source: PlacementSource;
    /** What the directory says, whatever an admin fixed. */
    directory: { groupId: string; name: string | null } | null;
  };
  lead: {
    current: { userId: string; name: string | null } | null;
    source: PlacementSource;
    directory: { userId: string; name: string | null } | null;
  };
}

/** The PUT body: "directory" hands that field back to the directory; an id (or null) is the admin's fix. */
export interface PlacementChangeBody {
  parent?: "directory" | { groupId: string | null };
  lead?: "directory" | { userId: string | null };
}
