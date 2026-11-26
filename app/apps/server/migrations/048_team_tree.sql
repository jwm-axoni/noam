-- Team tree: which team a team is part of, and who leads it.
--
-- Nothing here changes who can read what. A team space is a FILTER over the
-- one pool of pages (the web's space switcher); permissions stay on folders.
--
-- The tree comes from the company directory: each person's manager arrives
-- over SCIM (the enterprise extension's `manager`, kept raw in
-- `scim_users.manager_ref` and resolved when the tree is read, since the
-- manager may be provisioned after their reports). `src/groups/tree.ts`
-- works out each team's lead and parent from it. An owner/admin can fix a
-- team the directory gets wrong: `parent_override` / `lead_override` = true
-- means the stored column is the admin's answer (NULL included: "top level",
-- "no lead") and the directory's guess is ignored for that team.

ALTER TABLE scim_users ADD COLUMN manager_ref TEXT;

-- Target of the parent FK below, so a parent is always a group of the same org.
CREATE UNIQUE INDEX groups_id_org_uidx ON groups (id, org_id);

ALTER TABLE groups
  ADD COLUMN parent_group_id TEXT,
  ADD COLUMN parent_override BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN lead_user_id TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  ADD COLUMN lead_override BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT groups_parent_same_org
    FOREIGN KEY (parent_group_id, org_id) REFERENCES groups (id, org_id),
  ADD CONSTRAINT groups_parent_not_self CHECK (parent_group_id IS NULL OR parent_group_id <> id);
