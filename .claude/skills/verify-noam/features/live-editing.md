# Live editing between two people

Two people open the same page; what one types shows up for the other within a second or two, each sees the other's cursor and name, the server stores the change, and a person with view access cannot type into it.

## Sub-features

- `live-typing` text typed by one person appears in the other's open editor without a reload.
- `live-stored` the server's `doc_updates` for the page grow with the edit.
- `live-presence` each sees the other's caret label (`.cm-remoteCaret-label`) with their name.
- `live-view-only` a viewer's editor is not editable (`contenteditable="false"`) and their typing reaches nobody.

## How to get to it (user POV)

- Two people open the same page from any list or link.

## Driving it with a two-context Playwright probe

Preconditions:

- `doctor.sh` all OK on a demo-seeded instance.
- An unverified page both can edit: `Engineering/Decisions/Two-week on-call cycle.md` (a verified page opens read-only until Edit).

- **Two people.** In one probe, open two browser contexts, sign in the owner in one and `marcus@testorg.demo` in the other, and open the page in both. Wait for `.web-note .cm-content` in each.
- **Typing reaches the other.** In context A, click `.web-note .cm-content`, press `Control+End` and type a unique string. In B, `waitForFunction` until `.web-note .cm-content`'s text includes it (15 s). Count `doc_updates` rows for the doc before and after; after must be larger.
- **Presence.** In A, wait for `.web-note .cm-remoteCaret-label` with Marcus's name, and in B for the owner's.
- **View-only.** For a page the member can only view, open it as that member: `.web-note .cm-content` has `contenteditable="false"`, typing changes nothing, and `doc_updates` does not grow.
- **Proof.** Screenshots of both contexts after the edit, the before/after `doc_updates` counts. `app/apps/desktop/scripts/web-e2e.mjs` (its W3 section) is the full version of this journey on its own seed; reuse its `waitIn` / `typeAtEnd` helpers.

## Gotchas

- Type with `keyboard.type` into the focused editor; setting text through CodeMirror's API skips the path a person uses.
- The page's own bridge writes to the server through the `/sync` socket on the HTTP port; a probe that blocks `/sync` tests the offline cache instead.
- A demo page's view-only member: the demo grants the whole workspace edit, so a view-only case needs a page in a team folder shared view-only (the showcase has one) or a share you add as the owner and remove after.
