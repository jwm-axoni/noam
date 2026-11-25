-- Managed spaces, scoped service identities and checks before data leaves
-- (Session 3, unit S3c). Additive only: no existing column changes meaning.
--
-- 1. MANAGED FOLDERS. A row here marks a folder, and so its whole subtree, as
--    a managed space: content that must not leave company control. It is an
--    EGRESS marker, not an access rule. The resolver (`permissions/resolver.ts`)
--    and its readable-set dual (`permissions/vault-docs.ts`) never read this
--    table; who can read a managed note is decided by the ordinary grants.
--    What the marker changes is where that content may go next: public links,
--    exports, shares to other teams, unapproved models and tools, and moves or
--    copies into unmanaged folders (`src/egress/policy.ts`).
--
--    `owner_group_id` is the department that owns the space (a share to it is
--    "inside" the space). `allowed_models` / `allowed_tools` are optional
--    per-space overrides that can only NARROW the org allowlist below: NULL
--    means "the org list", a set array means "the org list AND this one".
--    Deleting the folder deletes the marker (and the space with it).
CREATE TABLE managed_folders (
  folder_id      TEXT PRIMARY KEY REFERENCES folders (id) ON DELETE CASCADE,
  org_id         TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  owner_group_id TEXT REFERENCES groups (id) ON DELETE SET NULL,
  allowed_models TEXT[],
  allowed_tools  TEXT[],
  created_by     TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX managed_folders_org_idx ON managed_folders (org_id);

-- 2. The org allowlist of approved models and tools. Default-deny for managed
--    content: an org with no rows approves nothing, so a service identity
--    reads no managed note until an owner/admin names its model here.
CREATE TABLE egress_allowlist (
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('model', 'tool')),
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind, name)
);

-- 3. SERVICE IDENTITIES: an org-level agent principal that is not a person.
--    It acts as one AGENT participant row (migration 027) — the first token
--    kind that can authenticate as one — so MCP writes by it are attributed to
--    that row (`notes.last_edited_participant`) and never to a human
--    (`last_edited_by` stays NULL, `created_by` stays NULL).
--
--    Scope (`permissions/service-scope.ts`): its grants are its department or
--    group's view/edit share rows (exactly as a member of that group gets
--    them) plus the folders named in `service_identity_folders` (each a grant
--    at `max_permission` on that subtree); the result is capped at
--    `max_permission` and by org locks. Re-read on every call: nothing caches.
CREATE TABLE service_identities (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL UNIQUE REFERENCES participants (id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  max_permission TEXT NOT NULL CHECK (max_permission IN ('view', 'edit')),
  group_id       TEXT REFERENCES groups (id) ON DELETE SET NULL,
  created_by     TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at     TIMESTAMPTZ
);
CREATE INDEX service_identities_org_idx ON service_identities (org_id);

CREATE TABLE service_identity_folders (
  identity_id TEXT NOT NULL REFERENCES service_identities (id) ON DELETE CASCADE,
  folder_id   TEXT NOT NULL REFERENCES folders (id) ON DELETE CASCADE,
  PRIMARY KEY (identity_id, folder_id)
);

-- A service identity's bearer tokens (`svc_…`). Only sha256(token) is stored;
-- the plaintext is shown once, at mint. `model` (and optionally `tool`) is
-- the token's declared destination: managed content read by this token goes
-- to that model, so it must be on the allowlist. Re-minting with a different
-- model is a new row; revoking one leaves the identity's others.
CREATE TABLE service_tokens (
  id           TEXT PRIMARY KEY,
  identity_id  TEXT NOT NULL REFERENCES service_identities (id) ON DELETE CASCADE,
  org_id       TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  model        TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  tool         TEXT CHECK (tool IS NULL OR length(tool) BETWEEN 1 AND 200),
  created_by   TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  use_count    INTEGER NOT NULL DEFAULT 0,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX service_tokens_identity_idx ON service_tokens (identity_id);

-- 4. RUN TAINT. Per MCP run (`run_key`: the token id for an `mcp_` token;
--    `service:<identity id>` for every `svc_` token of one service identity,
--    so a second token of the same identity does not start clean; `user:<id>`
--    for OAuth), the managed spaces it read or wrote, with the last time it
--    did. A row is live for `EGRESS_RUN_WINDOW_MINUTES` after `last_at`; while
--    any row is live, writes outside those spaces are refused. Not an audit
--    record (that is `egress_audit`): rows are upserted in place and may be
--    pruned.
CREATE TABLE egress_taint (
  run_key           TEXT NOT NULL,
  org_id            TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  managed_folder_id TEXT NOT NULL,
  last_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_key, managed_folder_id)
);

-- 5. The EGRESS AUDIT: one row per decision about managed content leaving its
--    space, allowed or refused. Append-only, enforced below. No foreign keys,
--    like `mcp_audit`: the record has to outlive the token, the identity, the
--    folder and the org.
--
--    actor_kind: user (a signed-in session) | service (a svc_ token) |
--    agent_token | user_token (mcp_ tokens) | oauth.
--    action:     public_link | export | share | read | write | move.
--    destination: public_link | export | share:<type>:<id> | model:<name> |
--                 tool:<name> | folder:<id> | root.
CREATE TABLE egress_audit (
  id                 BIGSERIAL PRIMARY KEY,
  org_id             TEXT NOT NULL,
  at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_kind         TEXT NOT NULL
                     CHECK (actor_kind IN ('user', 'service', 'agent_token', 'user_token', 'oauth')),
  actor_id           TEXT NOT NULL,
  token_id           TEXT,
  participant_id     TEXT,
  action             TEXT NOT NULL
                     CHECK (action IN ('public_link', 'export', 'share', 'read', 'write', 'move')),
  destination        TEXT NOT NULL,
  doc_ids            TEXT[] NOT NULL DEFAULT '{}',
  managed_folder_ids TEXT[] NOT NULL DEFAULT '{}',
  outcome            TEXT NOT NULL CHECK (outcome IN ('allowed', 'refused')),
  reason             TEXT,
  tool               TEXT
);
CREATE INDEX egress_audit_org_at_idx ON egress_audit (org_id, at DESC);

CREATE FUNCTION egress_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'egress_audit is append-only';
END;
$$;

CREATE TRIGGER egress_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON egress_audit
  FOR EACH ROW EXECUTE FUNCTION egress_audit_append_only();

-- A row trigger never sees TRUNCATE, which would empty the table in one
-- statement. Refused too. (The table's OWNER can still disable a trigger or
-- drop the table: append-only here is a guard against the application and
-- its queries, not against the database owner.)
CREATE TRIGGER egress_audit_no_truncate
  BEFORE TRUNCATE ON egress_audit
  FOR EACH STATEMENT EXECUTE FUNCTION egress_audit_append_only();
