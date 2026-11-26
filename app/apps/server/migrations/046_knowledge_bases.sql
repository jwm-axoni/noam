-- Knowledge bases: every space's trusted area (src/knowledge/base.ts).
--
-- A row marks ONE folder, and so its whole subtree, as a space's knowledge
-- base. `group_id` names the team whose space it belongs to; NULL is the
-- company space's (the whole vault). One per space: at most one company row per
-- vault and one row per (vault, team).
--
-- What the marker changes is who reads the LIVE page. Inside a knowledge base,
-- people who can edit its folder, owners/admins and a page's named verifiers
-- work on the live draft as anywhere else. Everyone else who could read the
-- page reads only its published (approved) text, and a page with no approval
-- yet does not exist for them. The resolver applies that as a cap
-- (`permissions/resolver.ts effectivePermission` and its readable-set dual in
-- `permissions/vault-docs.ts`), so every live-content surface follows it.
--
-- Deleting the folder deletes the marker.
CREATE TABLE knowledge_bases (
  folder_id  TEXT PRIMARY KEY REFERENCES folders (id) ON DELETE CASCADE,
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  group_id   TEXT REFERENCES groups (id) ON DELETE CASCADE,
  created_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX knowledge_bases_company_uq ON knowledge_bases (vault_id) WHERE group_id IS NULL;
CREATE UNIQUE INDEX knowledge_bases_team_uq ON knowledge_bases (vault_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX knowledge_bases_org_idx ON knowledge_bases (org_id);

-- The page's path when it was approved. A reader of a published page sees the
-- name that was verified: a rename after publishing (`move_note` retitles
-- without a new approval) waits for the next verification like the text does.
-- NULL on approvals recorded before this column (the live name is used).
ALTER TABLE note_approvals ADD COLUMN rel_path TEXT;
