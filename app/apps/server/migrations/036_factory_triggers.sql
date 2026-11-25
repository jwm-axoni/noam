-- Factory triggers: automated submissions (src/factory/triggers.ts).
--
--   factory_triggers   one row per trigger: kind schedule | note_stale |
--                      note_created, its JSON config, and the firing state
--                      (next_fire_at for schedules, a (created_at, id)
--                      watermark for note_created, last_fired_at/last_error).
--
-- A trigger fires by submitting an ordinary factory request
-- (submitted_via = 'trigger', submitted_by = the trigger's creator, trigger_id
-- set), so the queue, the worker, review and the trace are unchanged.
-- Exactly-once per window/episode rides on the existing unique
-- (factory_id, submitted_by, idempotency_key) index.

CREATE TABLE factory_triggers (
  id                 TEXT PRIMARY KEY,
  factory_id         TEXT NOT NULL REFERENCES factories (id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('schedule', 'note_stale', 'note_created')),
  enabled            BOOLEAN NOT NULL DEFAULT true,
  -- Requests are submitted AS this user. Null once the account is deleted,
  -- which stops the trigger (it records last_error and fires nothing).
  created_by         TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- schedule:     { cron, timezone, inputs }
  -- note_stale:   { folderId?, states: [stale|overdue|unapproved], inputs }
  -- note_created: { folderId?, inputs }
  config             JSONB NOT NULL,
  last_fired_at      TIMESTAMPTZ,
  -- schedule only: the next scheduled instant (a missed window fires once).
  next_fire_at       TIMESTAMPTZ,
  -- note_created only: notes at or before (watermark_at, watermark_id) are done.
  watermark_at       TIMESTAMPTZ,
  watermark_id       TEXT,
  last_error         TEXT
);
CREATE INDEX factory_triggers_factory_idx ON factory_triggers (factory_id, created_at);
CREATE INDEX factory_triggers_due_idx ON factory_triggers (next_fire_at)
  WHERE enabled AND kind = 'schedule';

ALTER TABLE factory_requests DROP CONSTRAINT factory_requests_submitted_via_check;
ALTER TABLE factory_requests ADD CONSTRAINT factory_requests_submitted_via_check
  CHECK (submitted_via IN ('ui', 'mcp', 'api', 'trigger'));
-- Which trigger submitted it (NULL for a person's submission, or once the
-- trigger is deleted: the request and its trace outlive the trigger).
ALTER TABLE factory_requests ADD COLUMN trigger_id TEXT REFERENCES factory_triggers (id) ON DELETE SET NULL;
-- The note a note_stale / note_created trigger fired for. No FK: like
-- factory_sources.doc_id it is a trace that outlives the note. It is a GATE:
-- a viewer who cannot read this note sees the request's event-derived inputs
-- redacted, and its draft is treated as built from this note too (the
-- every-source checks include it).
ALTER TABLE factory_requests ADD COLUMN trigger_doc_id TEXT;
ALTER TABLE factory_requests ADD CONSTRAINT factory_requests_trigger_via_check
  CHECK (trigger_id IS NULL OR submitted_via = 'trigger');
ALTER TABLE factory_requests ADD CONSTRAINT factory_requests_trigger_doc_check
  CHECK (trigger_doc_id IS NULL OR submitted_via = 'trigger');
CREATE INDEX factory_requests_trigger_idx ON factory_requests (trigger_id) WHERE trigger_id IS NOT NULL;
