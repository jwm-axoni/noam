/**
 * The ONE definition of "the groups this user is in, in this org", shared by
 * the resolver (`resolver.ts sharePermission`) and its set-based dual
 * (`vault-docs.ts`), so the two cannot disagree about who a group grant
 * reaches.
 *
 * A group grant (`shares.principal_type = 'group'`) follows the org grant's
 * rules exactly: it applies only to a live MEMBER of the org (the callers gate
 * it on membership, as they gate the org grant), it is dropped by an item set
 * Private, it still lifts out of a sealed vault, and `locked` / `denied` rows
 * still cap it. Group rows are view/edit only, so a group never locks or
 * denies anything by itself.
 *
 * A deleted group resolves to nothing even if a share row survived: the
 * `deleted_at IS NULL` join is belt-and-braces over the delete path, which
 * removes the group's memberships and share rows in one transaction.
 */
export function userGroupIdsSql(userParam: string, orgParam: string): string {
  return `(SELECT gm.group_id FROM group_members gm
             JOIN groups g ON g.id = gm.group_id
            WHERE gm.user_id = ${userParam} AND g.org_id = ${orgParam}
              AND g.deleted_at IS NULL)`;
}
