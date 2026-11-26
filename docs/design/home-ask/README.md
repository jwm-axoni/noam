# Home Ask: option B, a big box in the banner

The owner picked **Option B: the Ask box inside the Home banner**. The banner holds a large question box with
suggested questions under it, and the answer opens in place under the box, pushing What's new down, with its
sources as cards on the right.

It reuses the note rail's Ask client and the server's Ask unchanged: `GET /api/orgs/:orgId/ask/status`, and
`POST /api/orgs/:orgId/ask` with **no `docId`**, because Home has no open note. Answers are approved-first on
the server, and each citation says whether approved text was read. A follow-up sends the earlier turns as
`history`, as the rail does. Every on-screen decision is in the pure `app/apps/desktop/src/web/homeAskModel.ts`
(tests: `src/web/__tests__/homeAskModel.test.ts`). The component is `src/web/HomeAsk.tsx`.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-optB.png](mockup-optB.png) | Idle: the big question box in the banner, suggested questions under it, nothing in the top bar |
| [mockup-optB-answer.png](mockup-optB-answer.png) | Answered: the answer in place under the box, sources as cards on the right, a follow-up box |

## Built screenshots

Taken from the real built web app (`pnpm run build:web`, served by the server on :3010) against the demo
seed, signed in as the demo owner, at 1280 px and 390 px. Every screenshot passed the shared layout check
(`app/apps/desktop/scripts/web-e2e-layout.mjs`) with no horizontal scroll. The preview server has no
`ASK_ANTHROPIC_API_KEY`, so the "not set up" screens come from the real server. For the idle and answered
screens the browser answered the two Ask routes itself, citing real demo notes. The source badges come from
the real `GET /api/notes/:id/approval` of those notes: the demo's Expense reimbursement was edited after it
was approved, so it shows "Approved text used".

| State | 1280 px | 390 px |
|---|---|---|
| Empty box with suggestions | [built-idle-1280.png](built-idle-1280.png) | [built-idle-390.png](built-idle-390.png) |
| Answered | [built-answer-1280.png](built-answer-1280.png) | [built-answer-390.png](built-answer-390.png), [built-answer-390-full.png](built-answer-390-full.png) (whole page) |
| Not set up (what the preview shows) | [built-not-set-up-1280.png](built-not-set-up-1280.png) | [built-not-set-up-390.png](built-not-set-up-390.png) |

`app/apps/desktop/scripts/web-e2e-home-ask.mjs` drives the same states on its own seed, and also covers
follow-ups, closing, a rate limit, a model the org's rules refuse, and dark mode.

## Parity list

Every element of the two mockups, and whether it is built.

### Idle (`mockup-optB.png`)

| # | Mockup element | Status |
|---|---|---|
| 1 | Banner: vault monogram and title | Built (already on Home) |
| 2 | Banner message under the title | Built: the admin's banner text. The default welcome for a Home nobody has set up now mentions asking a question too |
| 3 | Large question box with a sparkle icon | Built |
| 4 | Placeholder "Ask a question about <vault>…" | Built (`homeAskPlaceholder`) |
| 5 | Dark send button with an arrow | Built. It is disabled while the box is empty, loading or blocked |
| 6 | Suggested-question chips under the box | Built: a click asks at once. The questions are a short generic list in the model (`HOME_ASK_SUGGESTIONS`: "What changed this week?", "Where do I start as a new joiner?", "Who do I ask for help?"). **Deferred:** the mockup's vault-specific questions ("What are core hours?" …). Questions written for one vault need an admin-set list stored on the server (a new `org_home` field and a Home editor tab), and inventing them would show questions the vault may not answer |
| 7 | Edit banner button | Built (already on Home) |
| 8 | Footnote "Shown to everyone · edited by …" | Built (already on Home) |
| 9 | No Ask bar in the top bar | Built: the top bar only names Home |
| 10 | What's new and Find your way below the banner | Built (already on Home, unchanged) |

### Answered (`mockup-optB-answer.png`)

| # | Mockup element | Status |
|---|---|---|
| 11 | The question stays in the box, with a violet focus ring | Built |
| 12 | A clear (×) button in the box | Built ("Close the answer", or Escape in the box): it closes the conversation and brings Home back |
| 13 | The banner message, Edit banner and the footnote step aside while answering | Built (`bannerChrome`) |
| 14 | The answer opens in place under the box, pushing What's new down | Built |
| 15 | Bold runs in the answer | Built (`**bold**`, the only markup drawn, as in the rail) |
| 16 | Linked note names in the answer open the note | Built: `[[wikilinks]]` resolve against the vault's tree and open the note. A link to no known note is plain text |
| 17 | Superscript source numbers | Built after every link that names a cited note. **Deferred:** a number after a plain sentence ("…with their manager's okay.¹"). The server's answer has a citation list but no positions in the text, so the only honest place for a number is a link to that note |
| 18 | "Ask a follow-up…" box | Built: Enter sends the follow-up with the earlier turns as `history`. A new question typed in the top box starts a new conversation |
| 19 | Sources heading "From 3 notes · approved text first" | Built (`sourcesHeading`, singular for one note) |
| 20 | Numbered source cards: title and folders ("HR · Policies") | Built: the filename stem and its folders from the vault's tree. A click opens the note |
| 21 | "Approved" badge | Built: the citation's `approved` |
| 22 | "Approved text used" badge | Built: an approved card whose note's own approval (`GET /api/notes/:id/approval`, at most 8 per answer) says `draft`, so its live text has moved on and the answer came from the approved version |
| 23 | "Only notes you can open are used." | Built |

### Beyond the mockups

- **Not set up / model not allowed.** The box is disabled, no suggestions are shown, and a quiet notice under
  the box says why in the rail's words ("Ask isn't set up on this server yet. An administrator turns it on
  with an Anthropic API key." or "Your organization's AI rules don't allow the model Ask uses."). If the status
  cannot be read, it says so.
- **A note read as it stands** (no approval at all) gets a grey "Not approved" badge.
- **Errors** (rate limit, provider down, …) are shown in plain words in the answer card, using the rail's
  `askErrorMessage`.
- **390 px:** the answer and the source cards stack, and the chips wrap.
