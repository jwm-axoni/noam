import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import {
  BUILTIN_IDS,
  BUILTIN_PRESETS,
  DEFAULT_PRESET_ID,
  FEATURE_CATALOG,
  FEATURE_CATALOG_VERSION,
  OFF_BY_DEFAULT_IDS,
  builtinPreset,
  isFeatureId,
  presetFeatureSet,
} from "./catalog.js";

/**
 * Feature presets, assignments and overrides (migration 037).
 *
 * VISIBILITY ONLY, NEVER AUTHORIZATION — see `catalog.ts`. The answer this
 * module gives decides which menus and sidebar sections a person's app shows.
 * No permission check reads it, and none may: `src/permissions/` must never
 * import `src/features/`.
 *
 * Resolution, highest precedence first, per feature:
 *   0. an admin audience of `nobody` — off for everyone, admins included (the
 *      catalog's `offByDefault` features start with this one stored);
 *   1. the person's OWN choice (`feature_user_choices`): an opt-out always
 *      applies; an opt-in only while the feature's `userCanOptIn` policy
 *      (`feature_opt_in_policy`, else the catalog default) allows it;
 *   2. an admin per-user override (`feature_user_overrides`) — on or off;
 *   3. a per-feature audience (`feature_audiences`): `everyone` on, `nobody`
 *      off, `admins_only` on for owner/admin only, `groups` on for members of
 *      the named groups. Owners and admins count as inside every audience
 *      except `nobody` (they configure these features and must be able to see
 *      them);
 *   4. presets: owner/admin get Power (everything); anyone else gets the UNION
 *      of the presets assigned to the groups they are in, or the org's default
 *      preset when none of their groups has one.
 */

type Queryable = Pick<pg.Pool, "query">;

export type Audience = "everyone" | "groups" | "admins_only" | "nobody";
export const AUDIENCES: readonly Audience[] = ["everyone", "groups", "admins_only", "nobody"];

export interface PresetRow {
  id: string;
  name: string;
  builtin: boolean;
  features: string[];
  catalogVersion: number;
}

export interface FeatureConfig {
  presets: PresetRow[];
  defaultPresetId: string;
  assignments: { groupId: string; presetId: string }[];
  audiences: { feature: string; audience: Audience; groupIds: string[] }[];
  userOverrides: { userId: string; feature: string; enabled: boolean }[];
  /** Effective per-feature self-service policy, one entry per catalog feature. */
  optInPolicy: { feature: string; userCanOptIn: boolean }[];
}

/** Materialise the three built-ins and the settings row for an org, once. */
export async function ensureFeatureDefaults(orgId: string, db: Queryable = defaultPool): Promise<void> {
  for (const p of BUILTIN_PRESETS) {
    // No conflict target: a clash on the name index (impossible while the
    // built-ins exist first) must not fail a read either.
    await db.query(
      `INSERT INTO feature_presets (org_id, id, name, builtin, features, catalog_version)
       VALUES ($1, $2, $3, true, $4, $5) ON CONFLICT DO NOTHING`,
      [orgId, p.id, p.name, [...p.features], FEATURE_CATALOG_VERSION],
    );
  }
  // The settings row marks a workspace as set up, so the off-by-default
  // features get their `nobody` audience in the same statement, once: an admin
  // who later picks another audience (or "Set by presets") is never undone.
  await db.query(
    `WITH s AS (
       INSERT INTO feature_settings (org_id, default_preset_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING org_id
     )
     INSERT INTO feature_audiences (org_id, feature, audience)
     SELECT s.org_id, f, 'nobody' FROM s, unnest($3::text[]) AS f ON CONFLICT DO NOTHING`,
    [orgId, DEFAULT_PRESET_ID, [...OFF_BY_DEFAULT_IDS]],
  );
}

export async function loadFeatureConfig(orgId: string, db: Queryable = defaultPool): Promise<FeatureConfig> {
  await ensureFeatureDefaults(orgId, db);
  const presets = await db.query<{
    id: string;
    name: string;
    builtin: boolean;
    features: string[];
    catalog_version: number;
  }>(
    `SELECT id, name, builtin, features, catalog_version FROM feature_presets
      WHERE org_id = $1 ORDER BY builtin DESC, created_at, id`,
    [orgId],
  );
  // Built-ins in their canonical order (simple, standard, power), then customs.
  const order = (id: string) => {
    const i = BUILTIN_PRESETS.findIndex((p) => p.id === id);
    return i < 0 ? BUILTIN_PRESETS.length : i;
  };
  const presetRows = presets.rows
    .map((r) => ({
      id: r.id,
      name: r.name,
      builtin: r.builtin,
      features: r.features,
      catalogVersion: r.catalog_version,
    }))
    .sort((a, b) => order(a.id) - order(b.id));
  const settings = await db.query<{ default_preset_id: string }>(
    "SELECT default_preset_id FROM feature_settings WHERE org_id = $1",
    [orgId],
  );
  // A deleted group drops out: its share rows and memberships are gone and so
  // is its preset assignment, as far as anyone can observe.
  const assignments = await db.query<{ group_id: string; preset_id: string }>(
    `SELECT a.group_id, a.preset_id FROM feature_group_presets a
       JOIN groups g ON g.id = a.group_id AND g.deleted_at IS NULL
      WHERE a.org_id = $1 ORDER BY a.group_id`,
    [orgId],
  );
  const audiences = await db.query<{ feature: string; audience: Audience; group_ids: string[] }>(
    "SELECT feature, audience, group_ids FROM feature_audiences WHERE org_id = $1 ORDER BY feature",
    [orgId],
  );
  const overrides = await db.query<{ user_id: string; feature: string; enabled: boolean }>(
    `SELECT o.user_id, o.feature, o.enabled FROM feature_user_overrides o
       JOIN member m ON m."organizationId" = o.org_id AND m."userId" = o.user_id
      WHERE o.org_id = $1 ORDER BY o.user_id, o.feature`,
    [orgId],
  );
  return {
    presets: presetRows,
    defaultPresetId: settings.rows[0]?.default_preset_id ?? DEFAULT_PRESET_ID,
    assignments: assignments.rows.map((r) => ({ groupId: r.group_id, presetId: r.preset_id })),
    audiences: audiences.rows
      .filter((r) => isFeatureId(r.feature))
      .map((r) => ({ feature: r.feature, audience: r.audience, groupIds: r.group_ids })),
    userOverrides: overrides.rows
      .filter((r) => isFeatureId(r.feature))
      .map((r) => ({ userId: r.user_id, feature: r.feature, enabled: r.enabled })),
    optInPolicy: await loadOptInPolicy(orgId, db),
  };
}

async function loadOptInPolicy(
  orgId: string,
  db: Queryable,
): Promise<{ feature: string; userCanOptIn: boolean }[]> {
  const { rows } = await db.query<{ feature: string; user_can_opt_in: boolean }>(
    "SELECT feature, user_can_opt_in FROM feature_opt_in_policy WHERE org_id = $1",
    [orgId],
  );
  const stored = new Map(rows.map((r) => [r.feature, r.user_can_opt_in]));
  return FEATURE_CATALOG.map((f) => ({ feature: f.id, userCanOptIn: stored.get(f.id) ?? f.userCanOptIn }));
}

/** A person's own opt-in (true) / opt-out (false) choices in an org. */
export async function loadUserChoices(
  orgId: string,
  userId: string,
  db: Queryable = defaultPool,
): Promise<Map<string, boolean>> {
  const { rows } = await db.query<{ feature: string; enabled: boolean }>(
    "SELECT feature, enabled FROM feature_user_choices WHERE org_id = $1 AND user_id = $2",
    [orgId, userId],
  );
  return new Map(rows.filter((r) => isFeatureId(r.feature)).map((r) => [r.feature, r.enabled]));
}

/** May this person turn `feature` ON for themselves right now? */
export function canOptIn(config: FeatureConfig, feature: string): boolean {
  const policy = config.optInPolicy.find((p) => p.feature === feature)?.userCanOptIn ?? false;
  const nobody = config.audiences.some((a) => a.feature === feature && a.audience === "nobody");
  return policy && !nobody;
}

// ── resolution ────────────────────────────────────────────────────────────

export type FeatureReason =
  /** "Opted in by you" / "Turned off by you". */
  | { source: "user_opt_in" }
  | { source: "user_opt_out" }
  | { source: "user_override" }
  | { source: "audience"; audience: Audience; groupIds: string[] }
  | { source: "admin" }
  | { source: "preset"; presets: { id: string; name: string }[] };

export interface ResolvedFeature {
  id: string;
  label: string;
  enabled: boolean;
  /**
   * Why. For an enabled preset feature, `presets` lists the presets that turn
   * it on; for a disabled one, the person's presets (none of which do).
   */
  reason: FeatureReason;
}

export interface ResolvedFeatures {
  userId: string;
  role: string;
  /** The presets this person's answer starts from, and where each came from. */
  presets: { id: string; name: string; via: "admin" | "group" | "default"; groupIds: string[] }[];
  features: ResolvedFeature[];
  enabled: string[];
}

/**
 * What `userId` sees in org `orgId`, or null when they are not a member.
 * Pure over {@link FeatureConfig} + the person's role and groups, so the
 * preview and `/features/me` cannot disagree.
 */
export async function resolveFeatures(
  orgId: string,
  userId: string,
  db: Queryable = defaultPool,
  /**
   * The caller asking about THEMSELVES (`/features/me`): an audience reason
   * names only the groups they are in, never the org's other groups. The
   * admin preview keeps the full list.
   */
  opts: { ownView?: boolean } = {},
): Promise<ResolvedFeatures | null> {
  const roleRow = await db.query<{ role: string }>(
    `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2 LIMIT 1`,
    [orgId, userId],
  );
  const role = roleRow.rows[0]?.role;
  if (!role) return null;
  const groups = await db.query<{ group_id: string }>(
    `SELECT gm.group_id FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
      WHERE gm.user_id = $1 AND g.org_id = $2 AND g.deleted_at IS NULL`,
    [userId, orgId],
  );
  const config = await loadFeatureConfig(orgId, db);
  const choices = await loadUserChoices(orgId, userId, db);
  const mine = groups.rows.map((r) => r.group_id);
  const resolved = resolveFromConfig(config, userId, role, mine, choices);
  if (opts.ownView) {
    const own = new Set(mine);
    for (const f of resolved.features) {
      if (f.reason.source === "audience") f.reason = { ...f.reason, groupIds: f.reason.groupIds.filter((g) => own.has(g)) };
    }
  }
  return resolved;
}

export function resolveFromConfig(
  config: FeatureConfig,
  userId: string,
  role: string,
  userGroupIds: string[],
  choices: Map<string, boolean> = new Map(),
): ResolvedFeatures {
  const isAdmin = role === "owner" || role === "admin";
  const inGroups = new Set(userGroupIds);
  const byId = new Map(config.presets.map((p) => [p.id, p]));

  type Source = { preset: PresetRow; via: "admin" | "group" | "default"; groupIds: string[] };
  const sources: Source[] = [];
  if (isAdmin) {
    sources.push({ preset: powerPreset(byId), via: "admin", groupIds: [] });
  } else {
    const viaGroups = new Map<string, string[]>();
    for (const a of config.assignments) {
      if (!inGroups.has(a.groupId) || !byId.has(a.presetId)) continue;
      viaGroups.set(a.presetId, [...(viaGroups.get(a.presetId) ?? []), a.groupId]);
    }
    for (const [presetId, groupIds] of viaGroups) {
      sources.push({ preset: byId.get(presetId)!, via: "group", groupIds });
    }
    if (sources.length === 0) {
      const def = byId.get(config.defaultPresetId) ?? byId.get(DEFAULT_PRESET_ID);
      if (def) sources.push({ preset: def, via: "default", groupIds: [] });
    }
  }
  const sets = sources.map((s) => ({ s, set: presetFeatureSet(s.preset) }));
  const audiences = new Map(config.audiences.map((a) => [a.feature, a]));
  const overrides = new Map(
    config.userOverrides.filter((o) => o.userId === userId).map((o) => [o.feature, o.enabled]),
  );

  const features: ResolvedFeature[] = FEATURE_CATALOG.map((def) => {
    const base = { id: def.id, label: def.label };
    const aud = audiences.get(def.id);
    if (aud?.audience === "nobody") {
      return { ...base, enabled: false, reason: { source: "audience", audience: "nobody", groupIds: [] } };
    }
    const choice = choices.get(def.id);
    if (choice === false) return { ...base, enabled: false, reason: { source: "user_opt_out" } };
    if (choice === true && canOptIn(config, def.id)) {
      return { ...base, enabled: true, reason: { source: "user_opt_in" } };
    }
    const override = overrides.get(def.id);
    if (override !== undefined) {
      return { ...base, enabled: override, reason: { source: "user_override" } };
    }
    if (aud) {
      const enabled =
        aud.audience === "everyone" ||
        isAdmin || // inside every audience; `nobody` returned above
        (aud.audience === "groups" && aud.groupIds.some((g) => inGroups.has(g)));
      return {
        ...base,
        enabled,
        reason: { source: "audience", audience: aud.audience, groupIds: aud.groupIds },
      };
    }
    if (isAdmin) return { ...base, enabled: true, reason: { source: "admin" } };
    const on = sets.filter((x) => x.set.has(def.id));
    const named = (on.length > 0 ? on : sets).map((x) => ({ id: x.s.preset.id, name: x.s.preset.name }));
    return { ...base, enabled: on.length > 0, reason: { source: "preset", presets: named } };
  });

  return {
    userId,
    role,
    presets: sources.map((s) => ({
      id: s.preset.id,
      name: s.preset.name,
      via: s.via,
      groupIds: s.groupIds,
    })),
    features,
    enabled: features.filter((f) => f.enabled).map((f) => f.id),
  };
}

/** The org's Power row, or the catalog's (an admin always gets everything). */
function powerPreset(byId: Map<string, PresetRow>): PresetRow {
  const stored = byId.get("power");
  // An admin may have trimmed the Power preset for the groups it is assigned
  // to; owners/admins still get every feature — the preset only names it.
  return {
    id: "power",
    name: stored?.name ?? "Power",
    builtin: true,
    features: FEATURE_CATALOG.map((f) => f.id),
    catalogVersion: FEATURE_CATALOG_VERSION,
  };
}

// ── writes ────────────────────────────────────────────────────────────────

export const MAX_PRESETS = 50;
export const MAX_NAME = 64;
export const MAX_OVERRIDES = 5000;
export const MAX_AUDIENCE_GROUPS = 200;
const PRESET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export class FeatureConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface FeatureConfigPatch {
  presets?: { id: string; name: string; features: string[] }[];
  resetPresets?: string[];
  defaultPresetId?: string;
  assignments?: { groupId: string; presetId: string }[];
  audiences?: { feature: string; audience: Audience; groupIds: string[] }[];
  userOverrides?: { userId: string; feature: string; enabled: boolean }[];
  /** Per-feature `userCanOptIn`; features left out keep their current value. */
  optInPolicy?: { feature: string; userCanOptIn: boolean }[];
}

function fail(code: string, message: string): never {
  throw new FeatureConfigError(code, message);
}

function arr(x: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(x)) fail("invalid_body", `${field} must be an array`);
  if (x.length > max) fail("too_many", `${field} has more than ${max} entries`);
  return x;
}

function str(x: unknown, field: string): string {
  if (typeof x !== "string" || x.length === 0 || x.length > 200) fail("invalid_body", `${field} must be a string`);
  return x;
}

/** Shape-check a PUT body. Cross-row and database checks happen in {@link saveFeatureConfig}. */
export function parseFeaturePatch(body: unknown): FeatureConfigPatch {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fail("invalid_body", "Body must be an object");
  }
  const b = body as Record<string, unknown>;
  const out: FeatureConfigPatch = {};
  if (b.presets !== undefined) {
    out.presets = arr(b.presets, "presets", MAX_PRESETS).map((p, i) => {
      if (typeof p !== "object" || p === null) fail("invalid_body", `presets[${i}] must be an object`);
      const r = p as Record<string, unknown>;
      const id = str(r.id, `presets[${i}].id`);
      if (!PRESET_ID.test(id)) fail("invalid_preset_id", `presets[${i}].id must match ${PRESET_ID}`);
      if (typeof r.name !== "string") fail("invalid_body", `presets[${i}].name must be a string`);
      const name = r.name.trim();
      if (name.length < 1 || Array.from(name).length > MAX_NAME || CONTROL.test(name)) {
        fail("invalid_name", `presets[${i}].name must be 1-${MAX_NAME} characters`);
      }
      const features = arr(r.features, `presets[${i}].features`, FEATURE_CATALOG.length * 2);
      for (const f of features) if (!isFeatureId(f)) fail("unknown_feature", `Unknown feature: ${String(f)}`);
      return { id, name, features: [...new Set(features as string[])] };
    });
  }
  if (b.resetPresets !== undefined) {
    out.resetPresets = arr(b.resetPresets, "resetPresets", BUILTIN_PRESETS.length).map((x) => {
      const id = str(x, "resetPresets[]");
      if (!BUILTIN_IDS.has(id)) fail("not_builtin", `Only a built-in preset can be reset: ${id}`);
      return id;
    });
  }
  if (b.defaultPresetId !== undefined) out.defaultPresetId = str(b.defaultPresetId, "defaultPresetId");
  if (b.assignments !== undefined) {
    out.assignments = arr(b.assignments, "assignments", 2000).map((a, i) => {
      const r = (a ?? {}) as Record<string, unknown>;
      return { groupId: str(r.groupId, `assignments[${i}].groupId`), presetId: str(r.presetId, `assignments[${i}].presetId`) };
    });
    const seen = new Set<string>();
    for (const a of out.assignments) {
      if (seen.has(a.groupId)) fail("duplicate_group", `A group has one preset: ${a.groupId}`);
      seen.add(a.groupId);
    }
  }
  if (b.audiences !== undefined) {
    out.audiences = arr(b.audiences, "audiences", FEATURE_CATALOG.length).map((a, i) => {
      const r = (a ?? {}) as Record<string, unknown>;
      if (!isFeatureId(r.feature)) fail("unknown_feature", `Unknown feature: ${String(r.feature)}`);
      if (!AUDIENCES.includes(r.audience as Audience)) {
        fail("invalid_audience", `audiences[${i}].audience must be one of ${AUDIENCES.join(", ")}`);
      }
      const audience = r.audience as Audience;
      const groupIds =
        r.groupIds === undefined
          ? []
          : [...new Set(arr(r.groupIds, `audiences[${i}].groupIds`, MAX_AUDIENCE_GROUPS).map((g) => str(g, "groupIds[]")))];
      if (audience === "groups" && groupIds.length === 0) {
        fail("groups_required", `audiences[${i}]: "groups" needs at least one group`);
      }
      if (audience !== "groups" && groupIds.length > 0) {
        fail("groups_not_allowed", `audiences[${i}]: only "groups" takes groupIds`);
      }
      return { feature: r.feature, audience, groupIds };
    });
    const seen = new Set<string>();
    for (const a of out.audiences) {
      if (seen.has(a.feature)) fail("duplicate_feature", `One audience per feature: ${a.feature}`);
      seen.add(a.feature);
    }
  }
  if (b.userOverrides !== undefined) {
    out.userOverrides = arr(b.userOverrides, "userOverrides", MAX_OVERRIDES).map((o, i) => {
      const r = (o ?? {}) as Record<string, unknown>;
      if (!isFeatureId(r.feature)) fail("unknown_feature", `Unknown feature: ${String(r.feature)}`);
      if (typeof r.enabled !== "boolean") fail("invalid_body", `userOverrides[${i}].enabled must be a boolean`);
      return { userId: str(r.userId, `userOverrides[${i}].userId`), feature: r.feature, enabled: r.enabled };
    });
    const seen = new Set<string>();
    for (const o of out.userOverrides) {
      const k = `${o.userId}\u0000${o.feature}`;
      if (seen.has(k)) fail("duplicate_override", `One override per person and feature`);
      seen.add(k);
    }
  }
  if (b.optInPolicy !== undefined) {
    out.optInPolicy = arr(b.optInPolicy, "optInPolicy", FEATURE_CATALOG.length).map((o, i) => {
      const r = (o ?? {}) as Record<string, unknown>;
      if (!isFeatureId(r.feature)) fail("unknown_feature", `Unknown feature: ${String(r.feature)}`);
      if (typeof r.userCanOptIn !== "boolean") fail("invalid_body", `optInPolicy[${i}].userCanOptIn must be a boolean`);
      return { feature: r.feature, userCanOptIn: r.userCanOptIn };
    });
    if (new Set(out.optInPolicy.map((o) => o.feature)).size !== out.optInPolicy.length) {
      fail("duplicate_feature", "One policy per feature");
    }
  }
  return out;
}

/**
 * Apply a validated patch in one transaction. Each section present REPLACES
 * that section; absent sections are untouched. `presets` is the full list:
 * a custom preset left out is deleted (with its group assignments), a
 * built-in may not be left out. `resetPresets` restores a built-in's name and
 * features after `presets` is applied.
 */
export async function saveFeatureConfig(
  client: pg.PoolClient,
  orgId: string,
  actorId: string,
  patch: FeatureConfigPatch,
): Promise<void> {
  // One writer per org at a time: the checks below read what the writes change.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('features:' || $1))", [orgId]);
  await ensureFeatureDefaults(orgId, client);

  if (patch.presets) {
    const ids = new Set(patch.presets.map((p) => p.id));
    if (ids.size !== patch.presets.length) fail("duplicate_preset", "Preset ids must be unique");
    const names = new Set(patch.presets.map((p) => p.name.toLowerCase()));
    if (names.size !== patch.presets.length) fail("duplicate_name", "Preset names must be unique");
    for (const b of BUILTIN_PRESETS) {
      if (!ids.has(b.id)) fail("builtin_preset_required", `The built-in preset "${b.id}" cannot be deleted`);
    }
    const keep = [...ids];
    // The default must survive the delete below (the FK would refuse it with
    // a 500); a new default named in this same patch is moved first.
    const cur = await client.query<{ default_preset_id: string }>(
      "SELECT default_preset_id FROM feature_settings WHERE org_id = $1",
      [orgId],
    );
    const target = patch.defaultPresetId ?? cur.rows[0]?.default_preset_id;
    if (target !== undefined && !ids.has(target)) {
      if (patch.defaultPresetId !== undefined) fail("unknown_preset", `Unknown preset: ${target}`);
      fail("default_preset_deleted", "Pick another default before deleting this preset");
    }
    // Free every name first so a swap of two names does not trip the index.
    await client.query("UPDATE feature_presets SET name = id || ':' || md5(random()::text) WHERE org_id = $1", [orgId]);
    for (const p of patch.presets) {
      await client.query(
        `INSERT INTO feature_presets (org_id, id, name, builtin, features, catalog_version)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, id) DO UPDATE
           SET name = EXCLUDED.name, features = EXCLUDED.features,
               catalog_version = EXCLUDED.catalog_version, updated_at = now()`,
        [orgId, p.id, p.name, BUILTIN_IDS.has(p.id), p.features, FEATURE_CATALOG_VERSION],
      );
    }
    if (target !== undefined && target !== cur.rows[0]?.default_preset_id) {
      await client.query("UPDATE feature_settings SET default_preset_id = $2 WHERE org_id = $1", [orgId, target]);
    }
    await client.query("DELETE FROM feature_presets WHERE org_id = $1 AND NOT (id = ANY($2::text[]))", [
      orgId,
      keep,
    ]);
  }
  for (const id of patch.resetPresets ?? []) {
    const b = builtinPreset(id)!;
    await client.query(
      `UPDATE feature_presets SET name = $3, features = $4, catalog_version = $5, updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [orgId, id, b.name, [...b.features], FEATURE_CATALOG_VERSION],
    ).catch((err: { code?: string }) => {
      if (err.code === "23505") fail("duplicate_name", `Another preset is already called "${b.name}"`);
      throw err;
    });
  }

  const presetIds = new Set(
    (await client.query<{ id: string }>("SELECT id FROM feature_presets WHERE org_id = $1", [orgId])).rows.map(
      (r) => r.id,
    ),
  );

  if (patch.defaultPresetId !== undefined) {
    if (!presetIds.has(patch.defaultPresetId)) fail("unknown_preset", `Unknown preset: ${patch.defaultPresetId}`);
    await client.query(
      "UPDATE feature_settings SET default_preset_id = $2, updated_by = $3, updated_at = now() WHERE org_id = $1",
      [orgId, patch.defaultPresetId, actorId],
    );
  } else {
    const cur = await client.query<{ default_preset_id: string }>(
      "SELECT default_preset_id FROM feature_settings WHERE org_id = $1",
      [orgId],
    );
    // The FK would refuse a deleted default, but with a 500; say what happened.
    if (cur.rows[0] && !presetIds.has(cur.rows[0].default_preset_id)) {
      fail("default_preset_deleted", "Pick another default before deleting this preset");
    }
  }

  const groupIdsInPatch = [
    ...(patch.assignments ?? []).map((a) => a.groupId),
    ...(patch.audiences ?? []).flatMap((a) => a.groupIds),
  ];
  if (groupIdsInPatch.length > 0) {
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM groups WHERE org_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])",
      [orgId, [...new Set(groupIdsInPatch)]],
    );
    const live = new Set(rows.map((r) => r.id));
    const bad = groupIdsInPatch.find((g) => !live.has(g));
    if (bad) fail("unknown_group", `Unknown group: ${bad}`);
  }

  if (patch.assignments) {
    for (const a of patch.assignments) {
      if (!presetIds.has(a.presetId)) fail("unknown_preset", `Unknown preset: ${a.presetId}`);
    }
    await client.query("DELETE FROM feature_group_presets WHERE org_id = $1", [orgId]);
    for (const a of patch.assignments) {
      await client.query(
        "INSERT INTO feature_group_presets (org_id, group_id, preset_id) VALUES ($1, $2, $3)",
        [orgId, a.groupId, a.presetId],
      );
    }
  }

  if (patch.audiences) {
    await client.query("DELETE FROM feature_audiences WHERE org_id = $1", [orgId]);
    for (const a of patch.audiences) {
      await client.query(
        "INSERT INTO feature_audiences (org_id, feature, audience, group_ids) VALUES ($1, $2, $3, $4)",
        [orgId, a.feature, a.audience, a.groupIds],
      );
    }
  }

  if (patch.userOverrides) {
    const users = [...new Set(patch.userOverrides.map((o) => o.userId))];
    if (users.length > 0) {
      const { rows } = await client.query<{ userId: string }>(
        `SELECT "userId" FROM member WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
        [orgId, users],
      );
      const members = new Set(rows.map((r) => r.userId));
      const bad = users.find((u) => !members.has(u));
      if (bad) fail("unknown_user", `Not a member of this workspace: ${bad}`);
    }
    await client.query("DELETE FROM feature_user_overrides WHERE org_id = $1", [orgId]);
    for (const o of patch.userOverrides) {
      await client.query(
        "INSERT INTO feature_user_overrides (org_id, user_id, feature, enabled) VALUES ($1, $2, $3, $4)",
        [orgId, o.userId, o.feature, o.enabled],
      );
    }
  }

  for (const o of patch.optInPolicy ?? []) {
    await client.query(
      `INSERT INTO feature_opt_in_policy (org_id, feature, user_can_opt_in) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, feature) DO UPDATE SET user_can_opt_in = EXCLUDED.user_can_opt_in`,
      [orgId, o.feature, o.userCanOptIn],
    );
  }
}

// ── self-service opt-ins (the caller only) ────────────────────────────────

export interface OptInState {
  feature: string;
  label: string;
  /** May the caller turn it ON for themselves now (policy allows, no `nobody`)? */
  canOptIn: boolean;
  /** The caller's stored choice: true opted in, false opted out, null none. */
  choice: boolean | null;
  /** True when a stored opt-in is currently ignored (policy off or `nobody`). */
  inactive: boolean;
}

export async function getOptIns(orgId: string, userId: string, db: Queryable = defaultPool): Promise<OptInState[]> {
  const config = await loadFeatureConfig(orgId, db);
  const choices = await loadUserChoices(orgId, userId, db);
  return FEATURE_CATALOG.map((f) => {
    const choice = choices.get(f.id) ?? null;
    const can = canOptIn(config, f.id);
    return { feature: f.id, label: f.label, canOptIn: can, choice, inactive: choice === true && !can };
  });
}

/** Shape-check `{ choices: [{ feature, enabled: true | false | null }] }`. */
export function parseOptInPatch(body: unknown): { feature: string; enabled: boolean | null }[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) fail("invalid_body", "Body must be an object");
  const list = arr((body as Record<string, unknown>).choices, "choices", FEATURE_CATALOG.length);
  const out = list.map((c, i) => {
    const r = (c ?? {}) as Record<string, unknown>;
    if (!isFeatureId(r.feature)) fail("unknown_feature", `Unknown feature: ${String(r.feature)}`);
    if (r.enabled !== true && r.enabled !== false && r.enabled !== null) {
      fail("invalid_body", `choices[${i}].enabled must be true, false or null`);
    }
    return { feature: r.feature, enabled: r.enabled as boolean | null };
  });
  if (new Set(out.map((c) => c.feature)).size !== out.length) fail("duplicate_feature", "One choice per feature");
  return out;
}

/**
 * Apply the caller's choices: each listed feature is set (null clears it),
 * features left out are untouched. An opt-in the policy does not allow is
 * refused (400 `opt_in_not_allowed`) and nothing is written.
 */
export async function saveOptIns(
  client: pg.PoolClient,
  orgId: string,
  userId: string,
  choices: { feature: string; enabled: boolean | null }[],
): Promise<void> {
  const config = await loadFeatureConfig(orgId, client);
  for (const c of choices) {
    if (c.enabled === true && !canOptIn(config, c.feature)) {
      fail("opt_in_not_allowed", `You cannot turn on ${c.feature} yourself in this workspace`);
    }
  }
  for (const c of choices) {
    if (c.enabled === null) {
      await client.query("DELETE FROM feature_user_choices WHERE org_id = $1 AND user_id = $2 AND feature = $3", [
        orgId,
        userId,
        c.feature,
      ]);
    } else {
      await client.query(
        `INSERT INTO feature_user_choices (org_id, user_id, feature, enabled) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, user_id, feature) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [orgId, userId, c.feature, c.enabled],
      );
    }
  }
}
