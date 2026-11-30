-- Space admins: people a team space's admins added to run that space.
--
-- A team space (a group's space, `groups/tree.ts`) is run by its built-in
-- admins: the team's lead from the company directory and its stewards. This
-- table holds the OTHER people they hand the job to, the way a Confluence
-- space admin adds a co-admin. A space admin may change the space's settings
-- and its knowledge base (`knowledge/base-settings.ts canManageKnowledgeBase`)
-- and add or remove other space admins. It is never a grant: nothing under
-- `src/permissions/` reads this table, so who can READ a page is unchanged.
--
-- Workspace owners and admins can always run every space, so they need no row.
-- A row goes when the group is deleted (cascade below, and the soft delete is
-- filtered on read) and when the person leaves the workspace
-- (`orgs.ts revokeMembership`).

CREATE TABLE space_admins (
  group_id   TEXT NOT NULL,
  org_id     TEXT NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  added_by   TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  CONSTRAINT space_admins_group_same_org
    FOREIGN KEY (group_id, org_id) REFERENCES groups (id, org_id) ON DELETE CASCADE
);

CREATE INDEX space_admins_org_user_idx ON space_admins (org_id, user_id);
