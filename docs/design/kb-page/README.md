# Knowledge base page

The owner picked these mockups for the page a knowledge base note opens on, and **option A "Published /
Draft"** for the editor's switch. Two product decisions go with them: a page nobody has verified yet is
hidden from readers ("Hidden until first verified"), and agents read the verified text but never verify.

Every space can have one knowledge base: a marked folder whose pages have two versions. People who write
drafts there (owners, admins, anyone who can edit the knowledge base folder) and the page's named
reviewers see the live draft. Everyone else sees only the published version, the newest approval, and the
server enforces that on every surface (sync, search, export, comments, feeds, the Ask, MCP, public links).
The server half is `app/apps/server/src/knowledge/` (see the root `CLAUDE.md`, "knowledge bases").

## What a person sees

- **A reader** gets the published text and one mark under the title: "Verified" by the author's name and
  date. No switch, no buttons, no change marks. The sidebar's KNOWLEDGE BASE tree lists only pages that
  have been published, and only the folders that lead to one.
- **An editor** lands on the Published side of a "Published / Draft" switch (the owner's call after the
  mockups, which drew Draft selected); a page never published opens on Draft, its only side. The Draft
  side carries the number of changes since publishing. The byline says Draft, In review or Verified, a
  step strip on both sides shows where the page is (Draft, In review, Verified), and the top bar offers
  Submit for review. On the Draft side every
  change is marked in the text: added words underlined, removed words struck through, and the changer's
  initials, in their colour, right after the change. "View changes" opens Changes since published, one
  card per change in page order, each naming who made it.
- **A reviewer** (an owner or admin, or a person named on the page's rule) sees the same draft with Send
  back and Verify and publish once the page is In review. Verify and publish is the existing approval,
  signed with the sha256 of the draft in the editor, and only from the Draft side, so what gets published
  is the text the reviewer is looking at; the server refuses it if the draft moved on since. Pressed on the
  Published side, it opens the draft first and publishes nothing until it is pressed again.
- **Landing on a page:** the editor waits for the page's answer before it mounts, so an editor never sees
  the draft flash before Published. The Published side re-reads the page every 20 seconds so the count and
  the steps keep up, and only the Draft side counts as reading the page.
- **On this page** (the outline on the right) follows the scroll on both sides.

## How the pieces fit

- `app/apps/desktop/src/web/KnowledgeBase.tsx` draws the switch, byline, steps, buttons, outline,
  tree section and the changes dialog. `kbModel.ts` holds every decision (which side, which buttons, the
  breadcrumb, which knowledge base a space has, the marks and the cards), tested in
  `src/web/__tests__/kbModel.test.ts`.
- `src/lib/editor/changeMarks.ts` is the CM6 decoration field for the inline marks. The Draft side is the
  live editor with the marks on top; the Published side is a read-only view of the approved text.
- The data is `GET /api/notes/:docId/kb` (access, status, author, published text, the review request, and
  for live readers `changes`: the published text against the draft word by word, each change credited to
  the person whose save first carried it). One rule decides what counts as ONE change, and the server's
  count, the inline marks and the cards all use it (`joinsChanges` in `server/src/knowledge/changes.ts`,
  mirrored in `kbModel.ts`): edits by the same person separated by at most two words on one line are one
  change, and an edit that is only whitespace never starts one. A word someone replaced and someone later
  put back is not a change, and a section cut in one save and pasted elsewhere in a later save stays a move.
- The demo seed's `server/scripts/demo/kbShowcase.ts` builds the Sales knowledge base the mockups draw:
  pages in folders, "Pricing approval rules" with a draft two people changed since it was published, and
  "Partner pricing", never verified, which readers don't see.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-1-reader.png](mockup-1-reader.png) | The reader: published text, Verified mark, tree, outline |
| [mockup-2-optA-editor.png](mockup-2-optA-editor.png) | Option A, the editor: Published / Draft switch, change marks, steps |
| [mockup-3-reviewer.png](mockup-3-reviewer.png) | The reviewer: In review, Send back and Verify and publish |
| [mockup-shared-changes-publish.png](mockup-shared-changes-publish.png) | Shared view: Changes since published (left) and Publish to knowledge base (right) |

## Built screenshots

Taken from the real built web app (`pnpm --filter desktop build:web`, served by the server with
`WEB_APP_DIR=dist-web`) against the demo seed on a scratch database, by
`app/apps/desktop/scripts/web-e2e-kb.mjs`. Every screenshot passed the shared layout check
(`scripts/web-e2e-layout.mjs`).

| State | Screenshot |
|---|---|
| Reader, 1440 px | [built-reader-1440.png](built-reader-1440.png) |
| Editor, Draft side with marks, 1440 px | [built-editor-draft-1440.png](built-editor-draft-1440.png) |
| Editor, Published side, 1440 px | [built-editor-published-1440.png](built-editor-published-1440.png) |
| Changes since published, 1440 px | [built-changes-1440.png](built-changes-1440.png) |
| Reviewer, In review, 1440 px | [built-reviewer-1440.png](built-reviewer-1440.png) |
| Editor, 390 px | [built-editor-390.png](built-editor-390.png) |
| Publish to knowledge base, 1440 px | [built-publish-1440.png](built-publish-1440.png) |

## Parity with the mockups

**Built:** the reader view (links between published pages work for readers too); the Published / Draft switch with the change count; the Draft / In review /
Verified byline; the step strip; Submit for review, Send back, Verify and publish; the nested KNOWLEDGE
BASE tree (published pages only for readers); the outline that follows the scroll; inline change marks
with initials; Changes since published (the left of the shared mockup); Publish to knowledge base (the
right of the shared mockup: the ⋯ menu's "Publish to knowledge base…" on a page outside every knowledge base,
when this person writes drafts in one of the workspace's; Goes to, Approved by, the steps, then Submit for
review); the phone layout.

**Changed from the mockups (the owner's calls):** editors land on Published, not on the Draft the editor
mockup has selected, and the steps show on that side too; the words stay "Submit for review" and "Verified"
rather than the shared mockup's "Send for approval" and "Published".

**Deferred:**

- Change marks inside tables. The table is drawn as one block widget, which hides the marks the mockup
  shows on the "2 working days" cell. The change is still counted and listed in Changes since published.
- The "Approved by" field on the reviewer mockup, and a note box on Send back.
- The star and share avatars for a reader who sees the published version only (the share panel still
  lists grants, not the published-only reading).
- The tree is sorted by name, not by a hand-set order.
- Block spacing follows the house editor style, a little looser than the mockups.

**Publish to knowledge base** is the ordinary note move (the server decides who may write there) followed by
Submit for review; if the move lands and the submit is refused, the page waits in the knowledge base as a Draft
and a toast says so. A page approved before it moved in already has a published version, so its readers see that
approved version until the new draft is verified, and the dialog says so; a page never approved stays hidden.
"Approved by" names who can always verify (workspace owners and admins); people a page's own review rule names
can too, and the line does not list them. Agents do the same with MCP `move_note` and `submit_for_review`.

**Wording:** the shared mockup says "Send for approval", "Approve and publish" and "Published". The page
uses the knowledge base mockups' words ("Submit for review", "Verify and publish", "Verified"), which the
owner picked for this page.

**Known gaps** (server side, listed in the root `CLAUDE.md`): readers' search and Ask don't reach
published pages yet; an image embedded by a published page is refused to a reader; removing a reviewer
does not close their open connection until the next connect.
