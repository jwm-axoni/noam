-- The Home portal page's org-level settings (src/portal/ and the http home routes).
--
--   org_home   one row per org: the banner, the quick-link groups and the
--              pinned announcement. No row = an empty Home. PUT replaces the
--              row in full; the route validates every field, so the jsonb
--              columns only ever hold the shapes `portal/settings.ts` writes.
--
-- Note links store only a doc_id: titles and paths are resolved per reader on
-- every GET, so a note the reader cannot read is never named to them, and a
-- rename never leaves a stale title behind.

CREATE TABLE org_home (
  org_id        TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  -- { title, body, updatedBy, updatedAt } or NULL
  banner        JSONB,
  -- [ { title, links: [ { label, icon, color, target } ] } ]
  link_groups   JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(link_groups) = 'array'),
  -- { title, body, pinnedBy, pinnedAt } or NULL
  announcement  JSONB,
  updated_by    TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
