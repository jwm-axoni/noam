# Inbox

The owner picked **option A, "One Inbox with To sort and To approve chips"** (2026-11-27): one place for
what is waiting on you. New pages you or your agents have not filed land there, and so do pages waiting on
your approval. Chips switch between the two. Noam suggests a type from the page's properties, tags and name,
and one click files it.

One question went back to the owner before building, and the answer was **"New ones from you and your
agents"**: To sort holds pages with no type that are new from you and your agents, not every page in the
workspace that has no type.

This replaces the earlier Needs review screen (a list with a preview pane, option B of an older round). The
Inbox is now the middle list, and the real page opens beside it.

## How it works

- **The Inbox is the middle list**, like All notes or a type's list. Its header is its name and how many
  things are waiting. Under it are three chips: **All**, **To sort**, **To approve**, each with its count.
- **A row opens the page beside the Inbox.** The Inbox stays where it is, with the row marked, so the next
  one is a click away. Picking a list in the sidebar, or the Inbox's close button, puts the list back.
- **To sort** is your own new pages with no type: pages you made, or an agent made for you, in the last 30
  days. Pages a connected source imported and pages an Automation wrote are left out, and so are pages a
  set-up type already files by their properties. Each row has the page's name, how long ago it was made,
  the start of its text, who made it ("You", or the agent's name and "via MCP"), and one line:
  - **"Looks like a Meeting"** with **Change** and **File it**. File it writes `type: Meeting` into the
    page, which takes it out of the Inbox and into that type's list. Nothing else in the page changes.
  - **"No type yet"** with **Choose type** when there is nothing to go on.
  - **Change** and **Choose type** open the workspace's types, the suggested one first. Picking one files
    the page in that step. The last item is **Leave it without a type**, which takes the page out of your
    Inbox and changes nothing in the page.
- **What a page looks like** comes from, in order: a set-up type whose required properties the page has
  some of (a page with a date looks like a Meeting), a tag that is a type's name, a word in the page's name
  that is a type's name. It is only ever a suggestion.
- **To approve** leads with pages someone **sent for approval**: who sent it, what they said, and for
  someone who may approve it, **Waiting on you** with **Open** and **Approve and publish**. Approve and
  publish asks once ("Publish this version?") and then approves the page as it is at that moment. Someone
  who cannot approve it sees "In review" and Open.
- After those come pages that are only **due a check** (overdue, stale, not approved, due soon), each
  saying why in plain words, with **Snooze** and **Still accurate**, as the old screen had.
- **All** is the pages to sort and the pages sent for approval together, newest first, then the pages due a
  check. A page that is in both lists shows once, as its approval.
- **The sidebar's Inbox number** is the To approve count: pages sent for approval and pages due a check.
  Pages to sort never add to it (changed 2026-11-27; it used to be both lists together). It is the only
  number in the sidebar.
- Inside a team's space or My notes, the Inbox holds only that space's pages.
- Below 700 px the Inbox takes the screen, and an opened page covers it. Back returns to it.

## What an agent can do

- `list_inbox`: the person's To sort list. Each page's path, when it was made, who made it and what it
  looks like, plus the types a page can be filed under. No page text.
- `file_page`: file a page under a type (the same one-line change File it makes), or pass `type: null` to
  leave it without a type.

`list_inbox` works with a person's own token, or an agent token that person made **for the whole
workspace**: the list is that person's new pages across everything they can open, so a token limited to
some folders gets none of it, and a service identity has no person and no Inbox. Managed pages are left
out of what an agent is listed. Filing with `file_page` works for any token that can edit the page; leaving a page without a type needs a token that reaches the whole workspace, like `list_inbox`.

There is no agent tool for To approve. Agents can ask for a review (`submit_for_review`) but never approve.

Every decision is in the pure, tested `app/apps/desktop/src/web/inboxModel.ts` (which rows each chip shows
and in what order, the counts, what a row and its strip say); `Inbox.tsx` holds the column. On the server
the list and the suggestion are `app/apps/server/src/inbox/`. Browser proof:
`app/apps/desktop/scripts/web-e2e-inbox.mjs` (demo seed, at 1440, 1280 and 390 px) and
`app/apps/desktop/scripts/web-e2e-review.mjs` (pages only due a check). Server proof:
`app/apps/server/tests/inbox.test.ts`.

## Mockup

- [mockup-optA-chips.png](mockup-optA-chips.png): the picked option A, drawn at 1440 px. There is no phone
  drawing.

## Side by side

Built screenshots are from the real built web app (`pnpm run build:web`, served by the server) on the demo
seed, signed in as the demo owner. Every one passed the shared layout check. The demo has three new pages
with no type (one by the owner, two by agents), the owner's three My notes pages, two policies sent for
approval, and a handful of pages due a check, so the built counts differ from the drawing's.

| Screen | Side by side |
|---|---|
| All, with a page open beside it, 1440 px (the drawing's width) | [sxs-all-1440.png](sxs-all-1440.png) |
| The same at 1280 px | [sxs-all-1280.png](sxs-all-1280.png) |
| 390 px, the Inbox | [sxs-list-390.png](sxs-list-390.png) |
| 390 px, a page opened from it | [sxs-page-390.png](sxs-page-390.png) |

More built screens: [the Change menu](built-change-menu-1440.png), [To approve](built-to-approve-1440.png),
["Publish this version?"](built-confirm-1440.png), [dark mode](built-dark-1440.png),
[with the slim sidebar](built-slim-bar-1440.png), [nothing opened yet](built-nothing-open-1280.png),
[another member's Inbox](built-member-1280.png).

## Parity list

**Built as drawn**

- The Inbox as the middle list, the page open beside it, the opened row marked.
- The header's name and count, and the three chips with their counts.
- A page to sort: name, time, the start of its text, "You" or the agent's chip and "via MCP", and the
  dashed strip "Looks like a **Meeting**" with Change and File it.
- A page sent for approval: "<name> sent this for approval" and what they said, the sender's name, and the
  tinted strip "Waiting on you" with Open and Approve and publish.
- Newest first, the two kinds mixed in All.

**Different from the drawing**

- **The header has no sort, view or "+" buttons.** The Inbox is always newest first and there is nothing to
  switch, so the top stays clean.
- **File it and Approve and publish are the soft tinted button**, and the chosen chip is a soft tint, not
  solid black (the owner's rule since the drawing).
- **"4 changes since the last published version" is not on the row.** The row says who sent it and their
  note. The change count is on the page itself, in a knowledge base page's Draft side.
- **The page has no banner** ("Priya sent this for approval · See changes, Send back, Approve and
  publish"). A knowledge base page already has those buttons in its own top bar, and the row has Approve
  and publish. Other pages are approved from the row or their Verification window.
- **The top bar keeps the page's own trail**, not "Inbox › Page". The marked row and the sidebar say where
  you are.
- **"from the Ask box"** is not shown: the Ask does not make pages. A page says "You" or the agent's name.
- **A name's first letter is kept as the page has it**, and a suggested type is shown capitalised ("Doc")
  while File it writes it as other pages do (`doc`).
- **Approve and publish asks once**, in the row, before it publishes.
- The sidebar is today's: no numbers but the Inbox's, no Views, Folders or Archive, a Filters group, outline
  icons. The drawing predates those calls.
- The demo workspace is named "Demo Vault" where the drawing says "Demo Team".

**Added, not in the drawing**

- "No type yet" with Choose type, for a page with nothing to go on.
- "Leave it without a type", so the Inbox can be emptied without filing everything.
- Pages due a check (overdue, stale, not approved, due soon) under To approve, with Snooze and Still
  accurate. They were the whole of the old screen.
- "In review" for someone who can see a request but cannot approve it.
- A close button on the Inbox while a page is open beside it, and "Pick a page on the left to read it
  here." before one is.

**Known gaps**

- Someone who never uses types sees each new page of theirs in To sort for 30 days, unless they leave it
  without a type. There is no "don't ask me to sort" switch.
- A page made a moment ago is listed at once, with no preview until its text has reached the server. A
  page an agent makes with a type can show in To sort for a few seconds, until the list is read again.
- The suggestion looks at properties, tags and the page's name, not at what the page says.
- There is no "File all" for several pages at once.
- Agents cannot approve, so there is no agent tool for To approve.
