-- The company Home page's Featured cards and News posts (src/portal/).
--
--   featured  [ { docId, vaultId } ]  pages an owner/admin put on Home, in order.
--             Titles, excerpts, covers and the Verified mark are resolved per
--             reader on every GET, so a page the reader cannot open is never
--             named to them.
--   news      [ { id, title, body, groupId, target, postedBy, postedAt } ]
--             short posts by owners/admins. `groupId` is the team it is from
--             (a live group of the org, or null); `target` is an optional page
--             or https link, stored like a quick link's target.
--
-- Nothing lands on Home by itself any more: the "What's new" stream moved to
-- its own Recent changes page. The pinned announcement becomes the first News
-- post, keeping who pinned it and when, and its column goes away.

ALTER TABLE org_home
  ADD COLUMN featured JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(featured) = 'array'),
  ADD COLUMN news     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(news) = 'array');

UPDATE org_home
   SET news = jsonb_build_array(jsonb_build_object(
         'id',       md5(org_id || ':announcement'),
         'title',    announcement->>'title',
         'body',     COALESCE(announcement->>'body', ''),
         'groupId',  NULL,
         'target',   NULL,
         'postedBy', announcement->'pinnedBy',
         'postedAt', COALESCE(announcement->'pinnedAt', to_jsonb(updated_at))
       ))
 WHERE announcement IS NOT NULL AND announcement ? 'title';

ALTER TABLE org_home DROP COLUMN announcement;
