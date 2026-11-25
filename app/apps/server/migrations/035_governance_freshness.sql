-- Freshness governance and the Needs review feed (src/governance/).
--
--   governance_policies      one row per org: the vault-wide review default and
--                            the org's stale criteria, feed recipients and the
--                            AI handling of stale notes. No row = not governed.
--   governance_folder_rules  per-folder overrides of the review interval and
--                            reviewer. The CLOSEST rule up the parent_id chain
--                            wins; a rule with a NULL interval exempts the
--                            folder's subtree from every freshness criterion.
--   note_freshness           the sweep's verdict per live note (derived and
--                            rebuildable: the sweep replaces it wholesale).
--   note_reviews             append-only review history: "Still accurate"
--                            (resets every clock, like an approval) and
--                            per-user snoozes of a feed item.

CREATE TABLE governance_policies (
  org_id                                TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  -- Vault default. NULL interval = no periodic review (the org-level stale
  -- criteria below still apply).
  review_interval_days                  INTEGER CHECK (review_interval_days BETWEEN 1 AND 3650),
  reviewer_kind                         TEXT NOT NULL DEFAULT 'owner'
                                        CHECK (reviewer_kind IN ('owner', 'group', 'admins')),
  reviewer_group_id                     TEXT,
  -- Org-level stale criteria. NULL = that criterion is off.
  stale_after_no_edit_days              INTEGER CHECK (stale_after_no_edit_days BETWEEN 1 AND 3650),
  approval_drift_days                   INTEGER CHECK (approval_drift_days BETWEEN 0 AND 3650),
  -- An overdue review makes the note STALE (not only "overdue").
  review_due_counts                     BOOLEAN NOT NULL DEFAULT false,
  flag_unapproved_in_managed_after_days INTEGER CHECK (flag_unapproved_in_managed_after_days BETWEEN 0 AND 3650),
  -- Who sees a note in their feed, ON TOP OF the note's reviewer.
  feed_recipients                       TEXT[] NOT NULL DEFAULT ARRAY['note_owner']::text[]
                                        CHECK (feed_recipients <@ ARRAY['note_owner', 'admins']::text[]),
  ai_stale_mode                         TEXT NOT NULL DEFAULT 'normal'
                                        CHECK (ai_stale_mode IN ('normal', 'approved_text_flag', 'hidden')),
  updated_by                            TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at                            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((reviewer_kind = 'group') = (reviewer_group_id IS NOT NULL))
);

CREATE TABLE governance_folder_rules (
  folder_id            TEXT PRIMARY KEY REFERENCES folders (id) ON DELETE CASCADE,
  org_id               TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  review_interval_days INTEGER CHECK (review_interval_days BETWEEN 1 AND 3650),
  reviewer_kind        TEXT NOT NULL DEFAULT 'owner'
                       CHECK (reviewer_kind IN ('owner', 'group', 'admins')),
  reviewer_group_id    TEXT,
  CHECK ((reviewer_kind = 'group') = (reviewer_group_id IS NOT NULL))
);
CREATE INDEX governance_folder_rules_org_idx ON governance_folder_rules (org_id);

CREATE TABLE note_freshness (
  doc_id            TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE,
  org_id            TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id          TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('fresh', 'due', 'overdue', 'stale', 'unapproved')),
  -- Every criterion that holds: review_due, review_overdue, no_edit,
  -- approval_drift, unapproved.
  reasons           TEXT[] NOT NULL DEFAULT '{}',
  -- When the current state began (derived, so a re-sweep never moves it).
  since             TIMESTAMPTZ,
  last_reviewed_at  TIMESTAMPTZ,
  review_due_at     TIMESTAMPTZ,
  -- When the live text first moved off the current approval. Persisted so the
  -- drift clock survives version pruning (note_versions keeps only 50 per note).
  drift_since       TIMESTAMPTZ,
  -- The effective reviewer (closest folder rule, else the vault default).
  reviewer_kind     TEXT,
  reviewer_group_id TEXT,
  swept_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX note_freshness_org_state_idx ON note_freshness (org_id, state);
CREATE INDEX note_freshness_vault_state_idx ON note_freshness (vault_id, state);

CREATE TABLE note_reviews (
  id            BIGSERIAL PRIMARY KEY,
  -- No FK on doc_id, like note_approvals: history outlives soft deletes.
  doc_id        TEXT NOT NULL,
  org_id        TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id      TEXT NOT NULL,
  user_id       TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  action        TEXT NOT NULL CHECK (action IN ('still_accurate', 'snooze')),
  -- The live revision the reviewer confirmed (NULL when it had not reached the server).
  revision      TEXT,
  snoozed_until TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((action = 'snooze') = (snoozed_until IS NOT NULL))
);
CREATE INDEX note_reviews_doc_idx ON note_reviews (doc_id, action, id DESC);
CREATE INDEX note_reviews_user_idx ON note_reviews (user_id, doc_id) WHERE action = 'snooze';
