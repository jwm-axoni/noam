-- System health for IT (src/system/): the server's own vital signs, the
-- problems it ran into, and an audit log of admin changes. Admin-only; the
-- web's Settings > System page and the read-only MCP tools read it.
--
-- Nothing here holds page text, passwords or tokens. Problems are grouped by
-- a fingerprint (area + message with numbers, ids and emails taken out), so a
-- failure that repeats 10,000 times is one row with a count.

-- One row per server process start. A row whose process never wrote
-- stopped_at was not shut down cleanly (killed, out of memory, crashed): the
-- next start records it as a crash problem.
CREATE TABLE IF NOT EXISTS system_runs (
  id           TEXT PRIMARY KEY,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at   TIMESTAMPTZ,
  version      TEXT NOT NULL,
  hostname     TEXT NOT NULL,
  pid          INTEGER NOT NULL,
  -- Set by the next start once it has looked at this row.
  checked      BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS system_runs_started_idx ON system_runs (started_at DESC);

-- A sample of the vital signs every SYSTEM_SAMPLE_MINUTES (default 5), kept
-- SYSTEM_SAMPLE_RETENTION_DAYS (default 90). Sizes in bytes.
CREATE TABLE IF NOT EXISTS system_samples (
  id               BIGSERIAL PRIMARY KEY,
  run_id           TEXT NOT NULL,
  taken_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  cpu_pct          REAL NOT NULL,
  cpu_cores        INTEGER NOT NULL,
  rss_bytes        BIGINT NOT NULL,
  heap_used_bytes  BIGINT NOT NULL,
  mem_used_bytes   BIGINT NOT NULL,
  mem_limit_bytes  BIGINT NOT NULL,
  db_bytes         BIGINT NOT NULL,
  files_bytes      BIGINT NOT NULL,
  history_bytes    BIGINT NOT NULL,
  live_connections INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS system_samples_taken_idx ON system_samples (taken_at);

-- Warnings, errors and crashes, grouped. `detail` is the newest occurrence's
-- structured fields, already stripped of secrets (src/system/redact.ts).
CREATE TABLE IF NOT EXISTS system_problems (
  fingerprint TEXT PRIMARY KEY,
  level       TEXT NOT NULL CHECK (level IN ('warning', 'error', 'crash')),
  area        TEXT NOT NULL,
  message     TEXT NOT NULL,
  count       BIGINT NOT NULL DEFAULT 0,
  first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS system_problems_last_seen_idx ON system_problems (last_seen DESC);

-- Per-day occurrence counts, so "14 today" and "last 7 days" are honest.
CREATE TABLE IF NOT EXISTS system_problem_days (
  fingerprint TEXT NOT NULL REFERENCES system_problems (fingerprint) ON DELETE CASCADE,
  day         DATE NOT NULL,
  count       BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (fingerprint, day)
);

-- Bearer tokens for GET /metrics. sha256 only; the plaintext is shown once.
CREATE TABLE IF NOT EXISTS system_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);

-- One row: the alert settings.
CREATE TABLE IF NOT EXISTS system_settings (
  id                    BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  alerts_enabled        BOOLEAN NOT NULL DEFAULT true,
  storage_alert_pct     INTEGER NOT NULL DEFAULT 80 CHECK (storage_alert_pct BETWEEN 50 AND 99),
  last_storage_alert_at TIMESTAMPTZ,
  last_crash_alert_at   TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by            TEXT REFERENCES "user" (id) ON DELETE SET NULL
);
INSERT INTO system_settings (id) VALUES (true) ON CONFLICT DO NOTHING;

-- The admin audit log: who changed a setting, a permission, a token, a
-- member, a verification. Per workspace (org). Append-only: no UPDATE, no
-- TRUNCATE, and a DELETE only of a row older than 30 days (the retention
-- prune; ADMIN_AUDIT_RETENTION_DAYS is never below 30).
CREATE TABLE IF NOT EXISTS admin_audit (
  id          BIGSERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('user', 'agent', 'service', 'directory', 'system')),
  actor_id    TEXT,
  actor_name  TEXT NOT NULL,
  area        TEXT NOT NULL,
  action      TEXT NOT NULL,
  summary     TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS admin_audit_org_at_idx ON admin_audit (org_id, at DESC, id DESC);

CREATE OR REPLACE FUNCTION admin_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.at < now() - interval '30 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'admin_audit is append-only';
END;
$$;

DROP TRIGGER IF EXISTS admin_audit_no_update_delete ON admin_audit;
CREATE TRIGGER admin_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON admin_audit
  FOR EACH ROW EXECUTE FUNCTION admin_audit_append_only();

DROP TRIGGER IF EXISTS admin_audit_no_truncate ON admin_audit;
CREATE TRIGGER admin_audit_no_truncate
  BEFORE TRUNCATE ON admin_audit
  FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_append_only();
