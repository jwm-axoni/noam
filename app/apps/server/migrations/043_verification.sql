-- Verification rules per note type and per page, named verifiers, and the
-- review lifecycle (src/governance/verification.ts).
--
--   governance_type_rules  per org + frontmatter `type` value (lowercased): how
--                          notes of that type stay accurate. Part of the
--                          governance policy (PUT /governance `types`).
--   page_verification      one note's own rule; beats its type, which beats its
--                          closest folder rule, which beats the vault default.
--   note_lifecycle         a note's explicit lifecycle step on top of what the
--                          approvals already say: `in_review` (someone asked the
--                          verifiers to approve it) or `obsolete` (retired:
--                          exempt from review and dropped from AI search).
--
-- mode:  recurring  verifiers re-confirm every N days ("Still accurate")
--        approval   changes are approved (note_approvals); N days optional
--        off        exempt from every freshness criterion
--
-- verifiers is a JSON array of {"kind":"user"|"group","id":"..."}; empty means
-- "the note's owner", like reviewer_kind 'owner' on folder rules.

CREATE TABLE governance_type_rules (
  org_id               TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  type_value           TEXT NOT NULL CHECK (type_value = lower(btrim(type_value)) AND type_value <> ''),
  mode                 TEXT NOT NULL CHECK (mode IN ('recurring', 'approval', 'off')),
  review_interval_days INTEGER CHECK (review_interval_days BETWEEN 1 AND 3650),
  verifiers            JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(verifiers) = 'array'),
  PRIMARY KEY (org_id, type_value),
  CHECK (mode <> 'recurring' OR review_interval_days IS NOT NULL),
  CHECK (mode <> 'off' OR (review_interval_days IS NULL AND verifiers = '[]'::jsonb))
);

CREATE TABLE page_verification (
  doc_id               TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE,
  org_id               TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  mode                 TEXT NOT NULL CHECK (mode IN ('recurring', 'approval', 'off')),
  review_interval_days INTEGER CHECK (review_interval_days BETWEEN 1 AND 3650),
  verifiers            JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(verifiers) = 'array'),
  -- set (or last tightened over a rule set) by an owner/admin: the note's
  -- author may then only make it stricter and may not clear it.
  admin_set            BOOLEAN NOT NULL DEFAULT false,
  updated_by           TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (mode <> 'recurring' OR review_interval_days IS NOT NULL),
  CHECK (mode <> 'off' OR (review_interval_days IS NULL AND verifiers = '[]'::jsonb))
);
CREATE INDEX page_verification_org_idx ON page_verification (org_id);

CREATE TABLE note_lifecycle (
  doc_id     TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE,
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  state      TEXT NOT NULL CHECK (state IN ('in_review', 'obsolete')),
  -- in_review: the live revision the requester sent for approval.
  revision   TEXT,
  message    TEXT CHECK (message IS NULL OR length(message) <= 1000),
  set_by     TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  set_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX note_lifecycle_org_state_idx ON note_lifecycle (org_id, state);

-- The sweep's verdict now also says which rule applied and who verifies.
ALTER TABLE note_freshness DROP CONSTRAINT note_freshness_state_check;
ALTER TABLE note_freshness ADD CONSTRAINT note_freshness_state_check
  CHECK (state IN ('fresh', 'due', 'overdue', 'stale', 'unapproved', 'in_review'));
ALTER TABLE note_freshness
  ADD COLUMN rule_source TEXT CHECK (rule_source IN ('page', 'type', 'folder', 'vault')),
  ADD COLUMN mode        TEXT CHECK (mode IN ('recurring', 'approval', 'off')),
  ADD COLUMN review_interval_days INTEGER,
  ADD COLUMN verifiers   JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN lifecycle   TEXT CHECK (lifecycle IN ('in_review', 'obsolete'));
