# Relationships

The owner picked **option A, "Properties side panel"**: a panel on the right called Properties. The page's
properties sit on top, then its relationships (Area, Belongs to, Related to, plus ones you name yourself
with "+ Add relationship"), then the pages that link here. "Show related pages" in a row's right-click menu
opens the panel. Relationships are saved in the page's own properties, so agents read and set them over
MCP.

## How it works

- **A relationship is an ordinary property that holds links to pages.** The page's own text says, for
  example, `related_to: ["[[Booking travel]]", "[[Company cards]]"]`. Nothing is stored anywhere else, so
  the page's `.md` file, Obsidian, an agent and every app agree. A relationship points at pages and grants
  nothing: a link to a page someone cannot open is, for them, a link to nothing.
- **The panel** is the fifth tool on the right-hand rail (two sliders), and Properties in the ⋯ menu at phone
  width. It needs an open page.
  - **Properties**: the page's properties, name on the left and value on the right, edited in place like
    the row under the page's title, and "+ Add property".
  - **Area, Belongs to, Related to**: every page offers these three. Each lists its pages as cards (the
    page's own icon and name) and ends in a dashed **Add** box. Add opens a search over the pages you can
    open; Enter or a click adds the page. A card opens its page; hovering it (always, on a phone) shows
    Remove.
  - **+ Add relationship** asks for a name ("Depends on") and adds a group with that name. It is written
    to the page (as `depends_on`) when the first page is added, and goes away again with its last page.
  - **Linked from**: the pages whose text links here, as on Page info.
- **Which properties are relationships.** One that holds only links to pages is drawn as a group. An empty
  one is a group when it is one of the standard three, or one the page's type says holds pages. Everything
  else stays an ordinary property.
- **Relationships are drawn once.** The row under the page's title and the panel's property list leave them
  out; the groups are where they show.
- **A link names the page by its file name**, or by its whole path when another page shares the name, the
  same way a `[[link]]` in the text does.
- **Someone who can only read the page** sees the properties and the relationship cards and no way to
  change them. The Published side of a knowledge base page shows the published properties the same way.
- **Show related pages** in a row's right-click menu opens that page with the panel open.
- A row of a list that shows a relationship as a "Page properties" chip shows the page's name, not the
  brackets.
- Below 700 px the panel is the drawer's full-screen sheet, Remove is always shown, and fields are 16 px.

## What an agent can do

- `list_relationships`: a page's relationships, each with the pages it names (a link the agent's token
  cannot open, or that names no page, comes back as not found), plus the three every page offers.
- `add_relationship`: add a page to a relationship of a page, by the relationship's name ("Related to" or
  `related_to`) and the target's id, path or name. The relationship is made if the page has none by that
  name.
- `remove_relationship`: take one page out. The last one removes the property. When two pages share a name, only the links that point at the page asked for go.

Both writes follow the same rules as an agent's other edits (the token must be able to edit the page), make
one minimal change to the property's line. Adding to a property that holds something other than links is
refused; removing from one changes nothing.

Every decision is in the pure, tested `app/apps/desktop/src/web/relationsModel.ts` (which properties are
relationships, the groups, the one edit an add or a remove makes, the link text, what the search offers);
`PropertiesSidePanel.tsx` draws the panel. On the server the same shape is
`app/apps/server/src/knowledge/relationships.ts`. Browser proof:
`app/apps/desktop/scripts/web-e2e-relations.mjs` (demo seed, at 1440, 1280 and 390 px). Server proof:
`app/apps/server/tests/relationships.test.ts`.

## Mockup

- [mockup-optA-side-panel.png](mockup-optA-side-panel.png): the picked option A, drawn at 1440 px.

There is no phone drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo's Expense
reimbursement policy relates to pages the demo already has, so the names differ from the drawing's
(Benefits overview for People & HR, Budget owners for Finance policies, Booking travel and Company cards
for Travel and Company card rules).

| Screen | Side by side |
|---|---|
| The panel, 1440 px (the drawing's width) | [sxs-panel-1440.png](sxs-panel-1440.png) |
| The panel, 1280 px | [sxs-panel-1280.png](sxs-panel-1280.png) |
| The panel, 390 px | [sxs-panel-390.png](sxs-panel-390.png) |

More built screens: [the page search behind Add](built-add-search-1440.png),
[a name that is refused](built-name-refused-1440.png), [a relationship of your own](built-own-relationship-1440.png),
[Show related pages in the row menu](built-row-menu-1440.png), [where it lands](built-from-row-menu-1440.png),
[dark mode](built-panel-dark-1280.png), [a member who can only read the page](built-reader-1280.png),
[the search at 390 px](built-add-search-390.png).

## Parity list

**Built as drawn**

- A right-hand panel called Properties with a close button.
- The page's properties on top, name left and value right, then "+ Add property".
- A rule, then Area, Belongs to and Related to, each a list of page cards with the page's icon and name and
  a small page mark at the right, and a dashed Add box.
- A full-width outlined "+ Add relationship".
- A rule, then "Linked from" with the linking pages as links.
- The page keeps its quiet row of properties under the title.
- Saved in the page's properties; agents read and set them over MCP.
- "Show related pages" in the right-click menu opens the panel.

**Different from the drawing, on purpose**

- **The properties listed are the ones the page has.** The drawing shows Type, Status, Owner, Tags and
  Review by; the demo policy has type, owner and tags. Status and the review date are not properties of a
  page in Noam (the "Needs a check" mark under the title carries them), so they are not rows here.
- **Icons are outline icons** in the page's colour, never emoji (a later rule); the drawing has a plane and
  a card emoji.
- **Tags are soft tinted chips**, like every list, where the drawing outlines them.
- **The sidebar and top bar** are the current ones (no counts on rows, no Views, Folders or Archive).
- **Linked from** shows each page's folder at the right and a count, as Page info does.
- **Remove** shows on a card when it is hovered or focused, in place of the page mark.
- **A property's name is shown as the page writes it**, with a capital first letter, and can be renamed in
  place.

**Not built**

- **A "Has" list** (the pages that name this one in a relationship, per relationship). Linked from lists
  every page that links here, relationships included.
- **Auto-filing by relationship.** The drawing's note says auto-filing can use relationships. A type files
  pages by its required properties today; nothing was added for relationships.

**Known gaps**

- Renaming or moving the page a relationship names leaves the link pointing at the old name, the same as a
  `[[link]]` in the text.
- The desktop app's older typed relationships (the `noam-related` view in the page editor) are a separate
  thing and are not shown in this panel.
- A relationship named in the panel is not saved until a page is added to it, so it is gone if the panel
  closes first.
- Linked from follows the server's index, which trails an edit by a couple of seconds.
- A property written in YAML that Noam does not rewrite (an anchor, for example) makes the whole panel read-only with "Show as YAML".
- An agent cannot relate a page to a knowledge base page: agent tokens read a knowledge base's published
  text only, so `add_relationship` answers that no page matches and `list_relationships` reports such a
  link as not found.
- A page that writes one relationship twice in two spellings (`Related-To` and `related_to`) shows two
  groups, and Add or Remove in the second acts on the first.
- `related_to: null` followed by an agent's add keeps the `null` in the list, and the panel then shows the
  property as an ordinary list.
- After a pick, Esc or Cancel in the Add search, keyboard focus does not go back to the Add box.
- `list_relationships` is not counted against an agent's read budget, and its read of a managed page is
  logged under `read_note`.
- For a service token whose model is not approved for a managed space, whether `add_relationship` writes a
  page's name or its whole path can show that a page of the same name exists in that space.
- `add_relationship` knows a page that is already linked under another spelling (its path, its title, a
  `.md` ending, a heading or an alias) by resolving each stored link for the caller, and then changes
  nothing. The stored links are resolved on the text as it was when the call started, because the
  writer's plan cannot wait on a lookup: a link written under a NEW spelling by someone else in that
  moment is not seen, and the page can end up linked twice. Links already written twice are left alone.
