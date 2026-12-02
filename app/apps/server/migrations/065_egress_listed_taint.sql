-- Managed METADATA a person's own MCP run (or the Ask) was handed (issue #202):
-- the titles and paths a `list_notes` / `list_folders` returned from managed
-- spaces. It is NOT write taint (`egress_taint`, migration 033): a person's
-- assistant may list a managed space and then write elsewhere, by design. It
-- is read for ONE decision only: whether that run's next search query, which
-- may now carry those names, may be sent to an EXTERNAL embedding model
-- (`egress/policy.ts mcpQueryEmbedCheck`). Same shape and window as
-- `egress_taint`; a service token's listings still taint it for real.
CREATE TABLE egress_listed_taint (
  run_key           TEXT NOT NULL,
  org_id            TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  managed_folder_id TEXT NOT NULL,
  last_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_key, managed_folder_id)
);
