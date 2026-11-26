-- Knowledge base settings (src/knowledge/base-settings.ts).
--
-- A knowledge base (migration 046) is one marked folder; these are its rules.
-- A knowledge base with NO row here follows the defaults, so a new team sets up
-- nothing:
--
--   reviewers            NULL = the team's leads (its department stewards), else
--                        the workspace owners and admins. Otherwise a JSON array
--                        of {"kind":"user"|"group","id":"..."} from the directory.
--   draft_writers        who may edit (write drafts): 'team' (everyone on the
--                        team; the whole company for the company knowledge base),
--                        'reviewers' (reviewers only) or 'company'. It only ever
--                        NARROWS what the Access grants already allow, and never
--                        applies to workspace owners and admins.
--   recheck_days         how often a published page is re-checked (6 months).
--   reviewers_required   reviewers needed to publish (Advanced; enforced by the
--                        publish step, not by the sweep).
--   overdue_mode         what happens to a page overdue for its re-check
--                        (Advanced): 'label' shows it with an Overdue label,
--                        'hide' also takes it out of search, Ask and agents.
--
-- knowledge_base_type_rules (Advanced, "Different rules for a kind of page"):
-- per frontmatter `type` (lowercased) inside one knowledge base. They win over
-- the knowledge base's own settings and over the workspace's type rules.
-- recheck_days NULL = never re-checked; reviewers_required NULL = as the
-- knowledge base says.

CREATE TABLE knowledge_base_settings (
  folder_id          TEXT PRIMARY KEY REFERENCES knowledge_bases (folder_id) ON DELETE CASCADE,
  org_id             TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  reviewers          JSONB CHECK (reviewers IS NULL OR jsonb_typeof(reviewers) = 'array'),
  draft_writers      TEXT NOT NULL DEFAULT 'team' CHECK (draft_writers IN ('team', 'reviewers', 'company')),
  recheck_days       INTEGER NOT NULL DEFAULT 180 CHECK (recheck_days BETWEEN 1 AND 3650),
  reviewers_required SMALLINT NOT NULL DEFAULT 1 CHECK (reviewers_required IN (1, 2)),
  overdue_mode       TEXT NOT NULL DEFAULT 'label' CHECK (overdue_mode IN ('label', 'hide')),
  updated_by         TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_base_settings_org_idx ON knowledge_base_settings (org_id);

CREATE TABLE knowledge_base_type_rules (
  folder_id          TEXT NOT NULL REFERENCES knowledge_bases (folder_id) ON DELETE CASCADE,
  org_id             TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  type_value         TEXT NOT NULL CHECK (type_value = lower(btrim(type_value)) AND type_value <> ''),
  recheck_days       INTEGER CHECK (recheck_days BETWEEN 1 AND 3650),
  reviewers_required SMALLINT CHECK (reviewers_required IN (1, 2)),
  PRIMARY KEY (folder_id, type_value)
);
CREATE INDEX knowledge_base_type_rules_org_idx ON knowledge_base_type_rules (org_id);

-- The sweep's verdict can now say a knowledge base's rule applied.
ALTER TABLE note_freshness DROP CONSTRAINT note_freshness_rule_source_check;
ALTER TABLE note_freshness ADD CONSTRAINT note_freshness_rule_source_check
  CHECK (rule_source IN ('page', 'type', 'folder', 'vault', 'knowledge_base', 'knowledge_base_type'));
