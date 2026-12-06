# Inbox

The Inbox is one list with three chips: To sort (your own new pages with no type yet, with a suggested type) and To approve (pages someone sent you for approval, then pages due a check), and All. Filing a page under a type takes it off To sort; approving publishes the version you read.

## Sub-features

- `inbox-chips` the header is "Inbox" and a count; chips All, To sort, To approve, each with its count.
- `inbox-sort` To sort lists the owner's new untyped pages, newest first, each with "Looks like a <Type>", Change and File it.
- `inbox-file` File it sets the page's `type` and the row leaves the list.
- `inbox-approve` a page waiting on you shows "Waiting on you" with Open and Approve and publish (which confirms first).
- `inbox-member` another member does not see the owner's pages in their To sort.
- `inbox-badge` the sidebar's Inbox number is the To approve count only.

## How to get to it (user POV)

- Inbox in the sidebar (`/v/demo-vault/review`). Below 700 px it takes the screen.

## Driving it with drive.mjs and web-e2e-inbox.mjs

Preconditions:

- `doctor.sh` all OK on a demo-seeded instance (the showcase adds three untyped pages, two by agents, and sends two policies for approval).

- **The screen, against the pick.** Run `node .claude/skills/verify-noam/scripts/drive.mjs --path /v/demo-vault/review --name inbox --wait ".web-inbox-row" --mockup docs/design/inbox/mockup-optA-chips.png`. Four screenshots and four side-by-sides; the rows show "Looks like a Meeting" / "Doc" and "Waiting on you". Name every difference from the mockup in words.
- **The full journey.** Run `DATABASE_URL=postgres://context:context@localhost:5439/context_verify_e2e node app/apps/desktop/scripts/web-e2e-inbox.mjs` (it wipes that database). Its PASS lines cover filing, Change, leaving a page without a type, Approve and publish, Snooze, the member's view and 390 px.
- **Handles.** Rows `.web-inbox-row` (with `data-kind` `sort` or a review kind), names `.web-inbox-name`, chips `.web-review-chip`; buttons by name: "File it", "Approve and publish", "Open", "Close Inbox"; menu items "Leave it without a type", "Snooze 7 days".
- **Proof.** The screenshots, the side-by-sides, and for a filing the page's `type` read back over MCP (`read_note`) or in `notes-list`.

## Gotchas

- A filed page stays hidden for 15 s and the counts are re-read 3.5 s later (the server's index trails a write); wait for the row to go, not a fixed sleep.
- The mockup's sample data differs from the demo seed (names, counts, the open page). Compare layout, chips and row anatomy, not the words.
- The Inbox number in the sidebar counts To approve only (the owner's call); To sort never adds to it.
- Serenity, the default theme, draws the quiet column wider than 700 px (docs/design/serenity-refresh/, PR 3b): text tabs, one reason line per row, actions only on the selected, hovered or focused row (hover a row before clicking its "File it"). Option A's look above (chips, "Waiting on you", the strips) is every other theme's: `web-e2e-inbox.mjs` runs in Graphite, and `web-e2e-list-serenity.mjs` proves the quiet column with the same actions.
- Serenity at 700 px and under draws the phone Inbox (PR 3c): a bottom sheet when the sidebar's Inbox is opened over a page, and rows whose Change, Choose type and Snooze open chips inside the row. A chip only selects; tap its confirm beside the trigger ("File as Meeting", "Snooze 7 days"). While one row is open the other rows' write words are grey and do nothing, and a row whose write is out takes no tap until the answer lands. A press that begins under 400 ms after what is under it changed does nothing (judged by its pointerdown's own time, so a press begun at 380 ms whose handler runs at 420 on a busy page still does nothing): the rows moved (a row opened or closed, a re-read, another tab), the Inbox moved or resized on screen (a resize, a rotation, zoom), the sheet or list came or went, or a layer over the write words came, moved or went (a toast, the sidebar sheet, Search) — the last only for presses where that layer was. When driving it, wait about half a second after each of those before pressing a write (setting the viewport size counts). Drive it with `web-e2e-inbox-phone-serenity.mjs`, which also counts the writes of every stray-tap gesture against a build of `main`; `WEB_E2E_ONLY=class,reread,slow,under,busy,life,focus,drawers,clicks` runs only its held-write, re-read, tab-switch, under-the-finger, busy-row, watcher-life, sheet-focus, other-drawers and click cases (`WEB_E2E_UNDER=resize,toast,…` narrows the under-the-finger ones; `WEB_E2E_UNDER_AT=380,395` and `WEB_E2E_UNDER_REPEAT=20` time and repeat their presses).
