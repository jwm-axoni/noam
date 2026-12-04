-- The Automations, Agents and Sources sidebar sections are off by default
-- (issue #249): a workspace starts with a `nobody` audience for each, which an
-- owner or admin replaces in Settings > Features > Advanced. New workspaces get
-- those rows from `features/store.ts ensureFeatureDefaults`; this gives them to
-- every workspace whose features were already set up. A workspace that stored
-- its own audience for one of them keeps it. Visibility only: nothing under
-- src/permissions/ reads this table. Safe to run again.
INSERT INTO feature_audiences (org_id, feature, audience)
SELECT s.org_id, f.feature, 'nobody'
  FROM feature_settings s
 CROSS JOIN (VALUES ('factories_section'), ('agents_section'), ('sources_section')) AS f (feature)
ON CONFLICT (org_id, feature) DO NOTHING;
