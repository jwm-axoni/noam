-- Feature presets, per-user sidebar prefs and personal spaces ("My notes").
-- See src/features/.
--
-- FEATURES ARE VISIBILITY ONLY, NEVER AUTHORIZATION. Nothing in
-- src/permissions/ may read these tables: a feature turned off hides a menu or
-- a sidebar section, it never stops anyone opening a note their access allows.
--
--   feature_presets          named feature bundles per org. Three built-ins
--                            (id 'simple' | 'standard' | 'power', `builtin`
--                            true) are materialised lazily on first use and can
--                            be edited, renamed and reset, never deleted.
--   feature_settings         one row per org: the preset for people in no group.
--   feature_group_presets    a preset per group/department.
--   feature_audiences        advanced per-feature audience (overrides presets).
--   feature_user_overrides   per-person on/off (overrides everything).
--   sidebar_prefs            the caller's own sidebar layout, JSONB.
--   personal_spaces          the private "My notes" folder per (vault, user).

CREATE TABLE feature_presets (
  org_id          TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  id              TEXT NOT NULL,
  name            TEXT NOT NULL,
  builtin         BOOLEAN NOT NULL DEFAULT false,
  features        TEXT[] NOT NULL DEFAULT '{}',
  -- Catalog version the feature list was last saved against. A catalog feature
  -- introduced LATER than this is not in the list by construction; the
  -- resolver decides it from the catalog entry instead (src/features/catalog.ts).
  catalog_version INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);
CREATE UNIQUE INDEX feature_presets_org_name_uq ON feature_presets (org_id, lower(name));

CREATE TABLE feature_settings (
  org_id            TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  default_preset_id TEXT NOT NULL,
  updated_by        TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, default_preset_id) REFERENCES feature_presets (org_id, id)
);

CREATE TABLE feature_group_presets (
  org_id     TEXT NOT NULL,
  group_id   TEXT NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  preset_id  TEXT NOT NULL,
  PRIMARY KEY (group_id),
  FOREIGN KEY (org_id, preset_id) REFERENCES feature_presets (org_id, id) ON DELETE CASCADE
);
CREATE INDEX feature_group_presets_org_idx ON feature_group_presets (org_id);

CREATE TABLE feature_audiences (
  org_id    TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  feature   TEXT NOT NULL,
  audience  TEXT NOT NULL CHECK (audience IN ('everyone', 'groups', 'admins_only', 'nobody')),
  group_ids TEXT[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (org_id, feature)
);

CREATE TABLE feature_user_overrides (
  org_id  TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  feature TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  PRIMARY KEY (org_id, user_id, feature)
);

CREATE TABLE sidebar_prefs (
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  prefs      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

-- Keyed by (vault, user), never by path: the folder may be renamed or moved and
-- stays the same person's space. Deleting the folder drops the mapping, and the
-- next POST makes a fresh one.
CREATE TABLE personal_spaces (
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  folder_id  TEXT NOT NULL UNIQUE REFERENCES folders (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vault_id, user_id)
);

-- Self-service opt-ins ("power mode"). An admin decides per feature whether a
-- person may turn it on for themselves (`feature_opt_in_policy`; absent row =
-- the catalog's `userCanOptIn` default). A person's own choices live in
-- `feature_user_choices`: `enabled` true = opted in, false = opted out.
-- Opting OUT is always allowed; opting IN only while the policy allows it and
-- no admin audience says `nobody` (a stored opt-in is ignored, not deleted,
-- while either is the case).
CREATE TABLE feature_opt_in_policy (
  org_id          TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  feature         TEXT NOT NULL,
  user_can_opt_in BOOLEAN NOT NULL,
  PRIMARY KEY (org_id, feature)
);

CREATE TABLE feature_user_choices (
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  feature    TEXT NOT NULL,
  enabled    BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, feature)
);
