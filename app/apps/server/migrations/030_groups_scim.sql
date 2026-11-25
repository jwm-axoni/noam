-- Groups, departments, stewards and SCIM provisioning (handoff Session 3, unit S3a).
-- Everything here is ADDITIVE: no column is dropped or narrowed, and every
-- existing share row keeps meaning exactly what it meant.
--
-- 1. Org-scoped groups. `kind` is 'group' (many-to-many) or 'department' (a
--    user is in at most one per org). `external_id` is the IdP's id for the
--    group (SCIM `externalId`). A deleted group keeps its row (`deleted_at`)
--    but loses its memberships and its share rows in the same transaction
--    (src/groups/store.ts), so nothing can resolve through a dead group.
--    `kind` is immutable after creation: the denormalised copy on
--    group_members below relies on it.
CREATE TABLE groups (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('group', 'department')),
  external_id TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ,
  -- Target of the composite FKs below, so a membership row cannot claim an
  -- org or kind its group does not have.
  UNIQUE (id, org_id, kind)
);
CREATE UNIQUE INDEX groups_org_name_live_uidx
  ON groups (org_id, lower(name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX groups_org_external_live_uidx
  ON groups (org_id, external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL;

-- 2. Membership. `org_id` and `kind` are copied from the group (enforced by
--    the composite FK) so the one-department rule is a plain partial unique
--    index rather than a trigger.
CREATE TABLE group_members (
  group_id   TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (group_id, org_id, kind) REFERENCES groups (id, org_id, kind) ON DELETE CASCADE
);
CREATE UNIQUE INDEX group_members_one_department_uidx
  ON group_members (org_id, user_id) WHERE kind = 'department';
CREATE INDEX group_members_user_idx ON group_members (user_id, org_id);

-- 3. Department stewards: users who may manage shares on content granted to
--    their department (src/http/routes/shares.ts canManage). Departments only,
--    which the constant `kind` column + composite FK enforce.
CREATE TABLE group_stewards (
  group_id   TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'department' CHECK (kind = 'department'),
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (group_id, org_id, kind) REFERENCES groups (id, org_id, kind) ON DELETE CASCADE
);
CREATE INDEX group_stewards_user_idx ON group_stewards (user_id, org_id);

-- 4. A share can now name a group. Group rows carry view/edit only (enforced
--    by POST /api/shares); `locked` and `denied` stay user/org overlays.
ALTER TABLE shares DROP CONSTRAINT IF EXISTS shares_principal_type_check;
ALTER TABLE shares
  ADD CONSTRAINT shares_principal_type_check
  CHECK (principal_type IN ('user', 'org', 'group'));

-- 5. SCIM bearer tokens, one or more per org. Like mcp_tokens: only a sha256
--    hash of the plaintext is stored, plus a short prefix for display.
--    Revoke = delete the row.
CREATE TABLE scim_tokens (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_by   TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX scim_tokens_org_idx ON scim_tokens (org_id);

-- 6. The SCIM view of a user in one org: the IdP's userName/externalId and
--    the last `active` value it set. The `active` a SCIM client READS is
--    derived from the `member` row (src/scim/service.ts), so an admin removing
--    someone by hand is reflected; deactivation removes the row, reactivation
--    re-inserts it.
CREATE TABLE scim_users (
  org_id      TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  user_name   TEXT NOT NULL,
  external_id TEXT,
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE UNIQUE INDEX scim_users_org_username_uidx ON scim_users (org_id, lower(user_name));
CREATE UNIQUE INDEX scim_users_org_external_uidx
  ON scim_users (org_id, external_id) WHERE external_id IS NOT NULL;
