-- S3a fix round 2: what SCIM needs to remember about a deactivation, so that
-- reactivation restores exactly what was there and nothing more.
--
--   created_account       true when this org's SCIM client CREATED the Noam
--                         account (POST /Users found no existing user). A
--                         deactivation signs out a person left in no org only
--                         if this is true or they were this org's member
--                         (deactivated_role set): an account merely linked
--                         while in no org is the person's own.
--   deactivated_role      the `member.role` removed at deactivation (admin or
--                         member; an owner is never deactivated). Restored on
--                         reactivation, so deactivating an admin does not
--                         demote them. Also marks "was this org's member when
--                         deactivated" for the sign-out rule above and the
--                         reactivation rule below; a repeated deactivation
--                         keeps it.
--   orgs_at_deactivation  the OTHER orgs the person belonged to at that
--                         moment. Reactivation is refused (409) if they have
--                         since joined any org not in this list: an org's IdP
--                         must not pull someone back who has moved on.
ALTER TABLE scim_users
  ADD COLUMN created_account BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN deactivated_role TEXT CHECK (deactivated_role IN ('admin', 'member')),
  ADD COLUMN orgs_at_deactivation TEXT[];
