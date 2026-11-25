-- The web Ask (src/ask/, POST /api/orgs/:orgId/ask): one row per ask a member
-- made, answered or refused. Append-only, like `egress_audit`: triggers refuse
-- UPDATE, DELETE and TRUNCATE. No foreign keys, so the record outlives the
-- user, the notes and the org.
--
-- It records WHO asked, WHERE, WHICH notes' text went to the model and WHICH
-- model, never what was asked: the question, the selection, the history and
-- the answer are not stored (like `mcp_audit`, which stores no arguments).
-- `question_chars` / `context_chars` are sizes only.
--
-- outcome: ok | refused (a gate said no: egress, access, stale_hidden, ...;
-- `reason` names it) | rate_limited | error (the provider failed or answered
-- unusably). The per-user rate limit counts this table's rows in the last
-- minute, `rate_limited` ones excepted, so it holds across instances.
CREATE TABLE ask_audit (
  id             BIGSERIAL PRIMARY KEY,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  org_id         TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  vault_id       TEXT,
  doc_id         TEXT,
  doc_ids        TEXT[] NOT NULL DEFAULT '{}',
  model          TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'rate_limited', 'error')),
  reason         TEXT,
  question_chars INTEGER NOT NULL DEFAULT 0,
  context_chars  INTEGER NOT NULL DEFAULT 0,
  suggestions    INTEGER NOT NULL DEFAULT 0,
  input_tokens   INTEGER,
  output_tokens  INTEGER
);
CREATE INDEX ask_audit_user_at_idx ON ask_audit (user_id, at DESC);
CREATE INDEX ask_audit_org_at_idx ON ask_audit (org_id, at DESC);

CREATE FUNCTION ask_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ask_audit is append-only';
END;
$$;

CREATE TRIGGER ask_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON ask_audit
  FOR EACH ROW EXECUTE FUNCTION ask_audit_append_only();

CREATE TRIGGER ask_audit_no_truncate
  BEFORE TRUNCATE ON ask_audit
  FOR EACH STATEMENT EXECUTE FUNCTION ask_audit_append_only();
