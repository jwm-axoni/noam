# Hiding the page list

The owner picked **option A "Edge tab"** on 2026-11-30, from the second round of mockups. The first
round (a Hide button in the list header with a chip in the top bar, a slim strip, and a Focus mode)
was turned down because it made the top of the page busier. The rule that came out of it: nothing new
at rest, and every control shows only on hover.

## What was picked

- Hovering the seam on the list's right edge draws a soft line and a small round tab with ‹. A click
  tucks the list away, and the page gets the room.
- With the list tucked away, hovering the same seam (now the sidebar's right edge, or the slim bar's)
  shows the tab with ›. A click pops the list back out.
- Ctrl/⌘ + Shift + \ does the same from anywhere. The sidebar keeps Ctrl/⌘ + \.
- The choice is personal and device-local (`localStorage["noam.web.list.folded"]`), like the
  sidebar's slim bar and the page width. It has no agent tool, since it is only a view preference.

Files: `mockup-optA-1-edge-tab-hover.png`, `mockup-optA-2-hidden-edge-hover.png` (picked), plus
`mockup-optB-1-header-toggle-hover.png` and `mockup-optC-2-peek-on-hover.png` (not picked).

## Parity list

| Mockup | Built | Same |
|---|---|---|
| Round tab with ‹ straddling the list's right edge, below the header | `built-edge-tab-hover-1280.png` | yes |
| Soft accent line down the seam while hovering | both built shots | yes |
| Tooltip "Hide list" plus shortcut | the shared sidebar tip (`useRailTips`) | text yes, shortcut drawn as plain text and not dimmed |
| Hidden: nothing new in the top bar, breadcrumb moves left | `built-hidden-rest-1280.png` | yes |
| Hidden: tab with › on the sidebar's edge, tooltip "Show Guides" | `built-hidden-edge-hover-1280.png` | yes |
| The list's row in the sidebar stays marked | both | yes |

Side by side: `sxs-edge-tab-hover.png`, `sxs-hidden-edge-hover.png` (mockup left, built right; the
mockups were drawn at 1440 px, the build at 1280 px).

## Rules

- The tab only exists beside an open page: on Home or any other non-note page the list shows as before.
- Never at phone width (below 700 px the list already takes the whole screen), and a saved choice is
  ignored there.
- Picking a list in the sidebar shows it again and clears the saved choice.
- The list stays mounted while it is tucked away, so its search and view choices are still there when
  it comes back.
- Keyboard: the tab can be reached with Tab and shows on focus. Focus moves to the other tab after a
  toggle.

Code: `app/apps/desktop/src/web/listFold.ts` (the pure rules and the setting), `ListEdge.tsx` (the
tab), `NoteListColumn.tsx` (`hide` prop), `WebApp.tsx` (wiring and the shortcut), `web.css`.

Browser proof: `app/apps/desktop/scripts/web-e2e-list-collapse.mjs` (demo seed).
