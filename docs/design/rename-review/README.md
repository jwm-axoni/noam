# Renaming a verified page

A new name breaks every [[link]] to a page, so by default renaming a verified page sends it back to
review, exactly like a text edit. A space's admins can turn that off for their space.

The owner picked **Option A, a "Verified pages" tab in Space settings**. Workspace owners and admins,
and for a team's space the team's leads, can change it. One choice, saved the moment you pick it:
"Send it back to review" (the default) or "Keep it verified". The rename window, the reviewer's Inbox
row and the page's "Renamed from" line were the same in all three options.

| Mockup | What it shows |
|---|---|
| [option-A.png](option-A.png) | Space settings › Verified pages |
| [shared-rename-and-inbox.png](shared-rename-and-inbox.png) | The rename window on a verified page, the reviewer's Inbox row and the page in review |

## Built screenshots that match it

Saved by `app/apps/desktop/scripts/web-e2e-rename-review.mjs` from the real built app (demo seed, page
"HR/Onboarding/Your first week"). The script also saves 1280 dark and 390 light versions of each.

| Built screenshot | Matches |
|---|---|
| [built-space-settings-verified-1280-light.png](built-space-settings-verified-1280-light.png) | Option A: the Verified pages tab |
| [built-space-settings-verified-390-dark.png](built-space-settings-verified-390-dark.png) | The same at 390 px, dark |
| [built-rename-window-1280-light.png](built-rename-window-1280-light.png) | Frame 2: the rename window with the blue note |
| [built-rename-window-390-dark.png](built-rename-window-390-dark.png) | The same at 390 px, dark |
| [built-renamed-page-1280-light.png](built-renamed-page-1280-light.png) | Frame 3, right: the page in review with "Renamed from" |
| [built-inbox-renamed-1280-light.png](built-inbox-renamed-1280-light.png) | Frame 3, left: the reviewer's Inbox row |
| [built-inbox-renamed-390-dark.png](built-inbox-renamed-390-dark.png) | The same at 390 px, dark |

## Parity list

| Mockup element | Status |
|---|---|
| Breadcrumb "<space> / Space settings", heading "<space> settings" | Built |
| Tabs Knowledge base / Verified pages | Built. The tab strip is the existing Space settings one (ink underline, as on the Knowledge base tab). A space with no knowledge base shows Verified pages alone. |
| "Verified pages" heading and description | Built, same words |
| Row "When someone renames a verified page" with its hint | Built, same words |
| Select: Send it back to review / Keep it verified | Built. Saves on pick; disabled with a plain line for people who can't change it. |
| "✓ Saved. Changed by <who> on <day>." | Built. Before any save it reads "Changed by <who> on <day>." once someone has changed it. |
| Rename window: name field, blue note naming the reviewer, Cancel, Rename | Built. The note shows only when the rename would go to review (verified, locked, the space reviews renames). The buttons keep the app's existing window style. |
| Page in review: "Changed since verified · waiting on <reviewer>" | Existing chip, unchanged |
| Line under the byline: pencil, "Renamed from **<old>** on <day>." | Built |
| Inbox row: title, Waiting on you, pencil + "<who> renamed it from ~~<old>~~", Open, Still accurate | Built. Still accurate shows when the page's rule is a recurring check; under approval steps the row keeps Approve and publish, since a new version needs an approval there. |

## Known differences

- The mockup draws a Space settings side list with "Back to People". The built page keeps the app's normal
  sidebar, like the existing Knowledge base tab.
- The mockup's tabs are blue; the built ones are the app's existing ink tabs.
- The mockup's page line ends "The text hasn't changed." The built line leaves that out: a later text edit
  keeps the same review open, and the line would then be wrong.
- The inline title is read-only on a locked page, so a rename there only happens after Edit; the rename
  window on the ⋯ and row menus is what warns.
- Moving a page to another folder keeps its name and its links, so it is not a rename and does not go to review.
- A team's space with no choice of its own shows the company's choice, with "Follows the company space's
  choice until you change it." under it (not in the mockup).
- On a page already in review for a text edit, a later rename keeps that review. The Inbox names who made the
  rename, which can differ from who edited it.
