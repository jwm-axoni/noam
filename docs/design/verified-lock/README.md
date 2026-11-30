# Verified lock mockup

The approved design for how a verified page shows that it is verified, and how someone edits it
knowingly.

The owner picked **Option A, byline badge + Edit confirm**. A verified page reads "By <owner> ·
Verified" under its title and opens read-only. Editors get an "Edit" button in the top bar. It asks
once ("Edit a verified page?"), then the page is editable and the button reads "Done". The first real
change sends the page back to its reviewer, and the byline then reads "Changed since verified ·
waiting on <reviewer>".

| Mockup | What it shows |
|---|---|
| [option-A.png](option-A.png) | Three frames: the locked page with the Verified tooltip, the Edit confirm, and the page while editing after a change. |

## Built screenshots that match it

Saved by `app/apps/desktop/scripts/web-e2e-verified-lock.mjs` from the real built app (demo seed, page
"HR/Onboarding/Your first week"). The script also saves 390 px and dark-mode versions of each.

| Built screenshot | Matches |
|---|---|
| [built-locked-tooltip-desktop.png](built-locked-tooltip-desktop.png) | Frame 1: locked, tooltip open |
| [built-edit-confirm-desktop.png](built-edit-confirm-desktop.png) | Frame 2: the Edit confirm |
| [built-editing-changed-desktop.png](built-editing-changed-desktop.png) | Frame 3: editing, "Changed since verified" |
| [built-edit-confirm-phone-dark.png](built-edit-confirm-phone-dark.png) | Frame 2 at 390 px, dark: the confirm as a bottom sheet |

## Parity list

| Mockup element | Status |
|---|---|
| Breadcrumb and star | Existing, unchanged |
| Presence avatars and the share button ("HR + 2 people") | Existing, unchanged. The built share button shows the real access label. |
| "Edit" button with a pencil in the top bar | Built. Shown only to people who can edit, and only while the page is locked. Icon only below 700 px. |
| ⋯ menu | Existing, unchanged |
| Page icon and title | Existing, unchanged |
| Owner avatar, "By Priya Nair", "·" | Built. The avatar uses the person's registry colour, not the mockup's fixed green. |
| Blue filled check-shield and "Verified" (a mark, not a pill) | Built, light and dark |
| Tooltip: "Verified <date>" / "by <who> · next check <date>" / "Click for details" | Built. Shown on hover and keyboard focus; clicking opens the existing verification window. |
| Property row (type, owner, Expand) | Existing, unchanged |
| Edit button pressed state (soft blue) while the confirm is open | Built |
| Confirm: shield, "Edit a verified page?", body naming the reviewer, Cancel, primary "Edit page" | Built. Closes on Esc, outside click and Cancel. A bottom sheet below 700 px. |
| "Done" primary button while editing | Built |
| "Changed since verified · waiting on Priya Nair" chip with shield | Built. It appears after the server sends the page back to review, a few seconds after the first change. |
| Text caret while typing | Not applicable (the browser's own caret) |

## Known differences

- The built page has a cover image and a tags property. The demo page has them; the mockup does not draw them.
- The lock is a UI lock on the sync socket. The editor is read-only, but a socket edit from another client is
  still accepted and sends the page back to review. Agents and HTTP writes are hard-locked (`verified_locked`
  unless `editVerified: true`).
- The page is editable for a moment while the verification GET is loading.
- Agents can still delete a verified page or move it to another folder: MCP `delete_note` and a `move_note` that keeps the name are not gated by the lock,
  which covers content writes. A `move_note` that renames is gated (see `docs/design/rename-review/`).
- When the owner has no name, the byline shows their email.
