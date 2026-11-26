# Inline comments: option B

The owner picked **Option B: a Comments panel on the note rail.** Commented text is highlighted in yellow.
Selecting text offers a Comment button. Threads live in a panel beside the note, with Open and Resolved tabs.
Clicking a highlight opens its thread, and clicking a thread scrolls to its text. On a phone, the selection bar
reads Copy | Comment, and a thread opens as a bottom sheet.

Comments are stored beside the note, never inside its Markdown. They live in the server tables
`comment_threads` and `comments` (migration 044). A thread is anchored to the highlighted text plus 32
characters either side. The web also stores Yjs relative positions (`anchor_rel`), which follow the text
through everyone's edits. If the text is gone, the thread says so instead of guessing.

Where the code lives:

- **Server routes:** `GET/POST /api/notes/:docId/comments`, `POST /api/comments/threads/:id/replies` and `…/resolve`, and `PATCH/DELETE /api/comments/:id`.
- **MCP tools:** `list_comments`, `add_comment`, `reply_comment` and `resolve_comment`.
- **Pure model:** every on-screen decision is in `app/apps/desktop/src/web/commentsModel.ts`, with tests in `src/web/__tests__/commentsModel.test.ts`.
- **Editor side:** the highlights and the selection toolbar are in `src/lib/editor/comments.ts`.
- **Panel:** `src/web/CommentsPanel.tsx`.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optB.png](mockup-optB.png) | The rail's seventh tool with a count, the panel (Open 2, Resolved 1, Newest), the open thread with Resolve and a reply box, the agent's collapsed thread, and the selection toolbar |
| [mockup-phone.png](mockup-phone.png) | 390 px: Copy \| Comment on a selection, and a tapped highlight's thread as a bottom sheet |

## Built screenshots

These were taken from the real built web app (`pnpm run build:web`, served with `WEB_APP_DIR=dist-web`), on the
demo seed (`seed-demo-org.ts --reset`), signed in as the demo owner. The showcase puts three threads on the HR
policy "Remote work":

- Marcus Reed and Priya Nair on the core hours, with an @mention.
- The "Docs steward" agent's comment over MCP, with Amara Okafor's reply.
- A resolved thread.

Every screenshot passed the shared layout check (`scripts/web-e2e-layout.mjs`).

| State | 1280 px | 390 px |
|---|---|---|
| Panel open on a thread, text selected (toolbar) | [built-panel-1280.png](built-panel-1280.png) | [built-select-390.png](built-select-390.png) |
| New comment composer | [built-new-1280.png](built-new-1280.png) | |
| Resolved tab | [built-resolved-1280.png](built-resolved-1280.png) | |
| A tapped highlight's thread as a bottom sheet | | [built-sheet-390.png](built-sheet-390.png) |

`app/apps/desktop/scripts/web-e2e-comments.mjs` drives all of it, end to end, against the real server:

- the badge and the highlights;
- clicking a highlight;
- selecting text and commenting, stored with its quote, context and Yjs positions;
- a reply with an "@" pick, stored with the user id;
- a teammate's reply from a second browser, which arrives live;
- Resolve and Reopen;
- both phone states.

## Parity list

| # | Mockup element | Status |
|---|---|---|
| 1 | Seventh rail tool, a speech bubble after Verification, blue count badge | Built: the count is open threads; the phone's ⋯ menu lists Comments too |
| 2 | Panel header "Comments" with the icon and a close button | Built |
| 3 | Open N / Resolved N tabs | Built |
| 4 | "Newest ▾" order | Built as a small select: Newest (latest activity) or Page order (whole-page first, then by position, missing text last) |
| 5 | Open thread card: "Comment · N replies", Resolve, ⋯ | Built. The count is replies (the mockup said "2 replies" over two comments; the build says "1 reply"). The ⋯ sits on each comment (Edit for its author, Delete for its author or an owner/admin; deleting the first comment deletes the thread), not on the card header |
| 6 | Quote with a yellow left bar | Built; grey when resolved; struck through with "The text this was on has changed or been removed." when the text is gone |
| 7 | Comments: initials avatar in the person's colour, name, time, body | Built: "2h ago", "Yesterday", "Nov 22"; an edited comment says "· edited" |
| 8 | @mention in link colour | Built: the "@" picker lists the vault's members; the mention is stored as a user id |
| 9 | `[[link]]` in a comment | Built: opens the note |
| 10 | Agent comment: square robot avatar and "Agent · via MCP" chip | Built; a person's own MCP comment says "via MCP" |
| 11 | Collapsed card: quote, first comment, "1 reply · Amara Okafor" | Built; click to open it |
| 12 | Reply box "Reply… / Enter to send" | Built: Enter sends, Shift+Enter is a new line |
| 13 | Footer "Select text in the page to comment on it" | Built |
| 14 | Yellow highlights, the open thread's darker | Built; resolved threads are not highlighted unless their card is open |
| 15 | Dark selection toolbar: B, link, Comment | Built. Bold and Link appear only when the note is editable, and a view-only reader still gets Comment. It sits **below** the selection (as in the mockup), because the existing highlight-colour bar sits above it |
| 16 | New-comment composer, quote with a blue bar, focused box, Cancel / Comment | Built |
| 17 | Resolved card: "Resolved by Priya Nair · Nov 24", Reopen | Built |
| 18 | Phone: Copy \| Comment selection bar | Built |
| 19 | Phone: thread as a bottom sheet with Resolve and Reply | Built: a sheet with a grab handle over a dimmed page |
| 20 | Live updates | Built (not in the mockup): a comment from anyone, an agent included, reaches readers of the note over the vault channel |

**Deferred:** @mention notifications (there is no notification system yet, so a mention is highlighted and
stored but nobody is told), comments in the desktop (Tauri) app, and comments on a past version.
