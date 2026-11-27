# Adding sections on the knowledge base front page

The knowledge base front page showed one card per section, but a section could only come into being as a
side effect (make a folder somewhere else, put a page in it). The owner asked for a way to add one. Two
places were drawn (2026-11-27) and the owner picked **option A, "On the front page"**: people who manage
the knowledge base get a dashed "Add section" card after the last section and a "⋯" menu on each card.
Everyone else sees the page exactly as before.

## How it works

- A **section is a folder** right under the knowledge base's own folder (a page right under it is in
  General). So adding, renaming and deleting a section are ordinary folder writes, with the server's own
  rules. Nothing new is stored.
- **Who sees the controls:** the people who manage that knowledge base (`canManage` on
  `GET /api/orgs/:orgId/knowledge-bases`: workspace owners and admins, and a team's leads for the team's).
- **Add section:** the dashed card opens a name box in place. Enter or "Add section" makes the folder and
  the new, empty card shows at once ("No pages yet."). Esc or Cancel closes it. A name is checked before
  anything is sent: not empty, 60 characters at most, none of `/ \ : * ? " < > |`, no leading or trailing
  dot, not ending in `.md` or `.html` (a section must never share a path with a page's file), not "General"
  (that is where pages without a section go), and not a name another section has.
- **⋯ on a card:** Rename (a small window with the name selected) and Delete section. Delete is off while
  the section holds pages, with "Move its 8 pages out first" under it. An empty section is deleted after a
  confirm.
- **Delete never takes pages with it.** The page counts what this person can see, so the server checks too:
  the web sends `DELETE /api/folders/:id?ifEmpty=1`, which answers 409 `folder_not_empty` and deletes
  nothing when the folder holds any page, subfolder or file, seen or not. The check and the delete are one
  locked step, so a page someone puts in the section at that very moment is not deleted with it.
- A section with no page yet shows only to the people who manage the knowledge base. Readers and draft
  writers see the same cards as before.
- Below 700 px the cards are one column; the name box and the menu stay inside the window.

## What an agent can do

The same three things, with tools agents already have: `create_folder` with `parentId` = the knowledge
base's `folderId` adds a section, `move_folder` renames one and `delete_folder` deletes an empty one (it
refuses a folder that holds anything unless told `recursive`). `list_knowledge_base` now says so in its
description, so an agent reading the tool list learns what a section is.

Every decision is in the pure, tested `app/apps/desktop/src/web/kbHomeModel.ts` (which sections show, the
name rules, when Delete is off, the server's refusals in plain words); `KbSections.tsx` holds the card, the
menu and the two small windows. Browser proof: `app/apps/desktop/scripts/web-e2e-kb-sections.mjs` (demo
seed, 45 checks at 1280 and 390 px). Server proof: `app/apps/server/tests/registry.test.ts`.

## Mockups

- [mockup-optA-on-the-front-page.png](mockup-optA-on-the-front-page.png): the picked option A
- [mockup-optB-in-settings.png](mockup-optB-in-settings.png): option B, in Space settings (not picked)

Both are drawn at 1440 px. There is no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner unless it says otherwise. Every one passed the shared layout check. The
demo workspace is named "Demo Vault" where the drawing says "Demo Team", its pages differ from the
drawing's, and the drawing still has the sidebar's count numbers, which the owner has since removed.

| Screen | Side by side |
|---|---|
| The name box with "Legal" typed and a section's menu open, 1280 px | [sxs-add-and-menu-1280.png](sxs-add-and-menu-1280.png) |
| Right after adding "Legal": the empty card, the dashed card closed again, 1280 px | [sxs-added-1280.png](sxs-added-1280.png) |
| A member who does not manage the knowledge base: no dashed card, no menus, 1280 px | [sxs-member-1280.png](sxs-member-1280.png) |
| 390 px, the name box | [sxs-add-390.png](sxs-add-390.png) |
| 390 px, a section's menu | [sxs-menu-390.png](sxs-menu-390.png) |

More built screens: [rename](built-rename-1280.png), [delete confirm](built-delete-1280.png),
[dark mode](built-add-and-menu-dark-1280.png).

## Parity list

**Built as drawn**

- The dashed card after the last section, for people who manage the knowledge base only.
- The open card: "+ New section", the name box with the book icon, "Add section" (soft tint) and "Cancel".
- "⋯" on every section card, with Rename.
- "Delete section", off with "Move its N pages out first" while the section holds pages.
- Everyone else sees the page as it was.

**Deferred**

- **Change icon** in the "⋯" menu. A section has no icon of its own yet: the card's icon is guessed from the
  section's name. Picking one needs a place to store it on the folder, a route and an agent tool, so it is
  its own change. The menu leaves the row out until then, rather than showing one that does nothing.

**Different from the drawing**

- Rename and the delete confirm open small windows (the drawing shows the menu only, not what a click does).
  They are the row menu's own windows.
- An empty section's card says "No pages yet." with no page count and no "See all" (the drawing has no
  empty section).
- The General card has no "⋯": it is not a folder, so there is nothing to rename or delete.
- The drawing's name box shows the keyboard focus ring; in the wide built shot the focus is in the open
  menu, so the ring is not drawn there. The 390 px shot shows it.

**Known gaps**

- "+ New page" still puts a page right under the knowledge base (General). To fill a new section, move a
  page into it with "Move to…" from the page's row menu.
- A section can look empty and still refuse to go: a subfolder, or a page the front page does not list (an
  index page, a page this person cannot see), counts for the server. The message says so, but the front
  page has no way to show or move those yet.
- The reason under a switched-off "Delete section" is not read out to a screen reader with the item: the
  menu skips items that are off, as the other menus do.
- After a section is deleted, keyboard focus goes back to the page, not to a neighbouring card.
- The check that a name is free looks at the sections this person can see. A name taken by a section they
  cannot see is refused by the server on rename ("There is already a section with that name."); on add the
  server adopts the folder that is already there.
