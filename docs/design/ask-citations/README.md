# Ask citations that jump to their section: option B

Issue #204, the visible part. The owner picked **Option B: page chip, sections on hover or tap**. Source chips (the
rail panel, the floating page card) and Home's source cards stay as they were, one per page. Hovering a source or
focusing it from the keyboard shows the sections the answer used, each with a short quote. On touch, and below
700 px, a tap does the same. A section opens the page scrolled to it, and the cited passage is lit once and fades.

Since PR #245 every citation carries `headingPath`, `blockId` and `passages`. This change adds one field on the
server: each passage's **`excerpt`**, its first words as one plain line of at most 160 characters. The excerpt is
cut by `@noam/contracts/excerpt` `passageExcerpt` from the text of the passage as it was sent. That text comes from
the gated, approved-first read, so it is the approved text for a draft and for a published-only reader. The
excerpt goes to the asker only. Nothing new reaches the model, and no migration is needed.

Where each decision lives:

- What a source shows and does: the pure `app/apps/desktop/src/web/askCitationsModel.ts`
  (tests `src/web/__tests__/askCitationsModel.test.ts`).
- Where a section is on the page: the pure `app/apps/desktop/src/lib/editor/sectionTarget.ts`
  (tests `src/lib/editor/sectionTarget.test.ts`). It finds the section by block id first, then by heading trail,
  over the shared block parser `@noam/contracts/blocks`.
- The scroll and the light: `lib/editor/sectionJump.ts`, decorations and a scroll only. It is on the live editor,
  the reading view and a knowledge base page's Published side.
- The drawing: `src/web/AskSources.tsx`, used by `AskShared.tsx` (rail and card chips) and `HomeAsk.tsx` (cards).

**Agents:** MCP gains nothing. `search_notes`, `read_note` and `list_blocks` already give an agent the heading path
and block id of what it read. The excerpt is a reading aid for a person.

## Mockups

| File | What it shows |
|---|---|
| [options.html](options.html) | All three options, self-contained |
| [option-b.png](option-b.png) | **Picked.** Rail, floating card, phone, Home and dark |
| [destination.png](destination.png) | After a click: the page at the section, the passage lit |
| [option-a.png](option-a.png), [option-c.png](option-c.png) | Not picked: the section inside the chip (A); sources grouped by page, sections listed under each (C) |

## Built screenshots

From the real built web app against the demo seed, signed in as the demo owner. The browser answers the two Ask
routes itself, because the run has no model key. Its citations have the server's shape, and their excerpts are cut
by the server's own `passageExcerpt` from the demo pages' real text. Every screenshot passed the shared layout
check (`app/apps/desktop/scripts/web-e2e-layout.mjs`).

| Place | 1280 px | 390 px |
|---|---|---|
| Rail panel, sections of "Working from home" | [built-rail-1280.png](built-rail-1280.png), dark [built-rail-popover-dark-1280.png](built-rail-popover-dark-1280.png) | [built-rail-390.png](built-rail-390.png) |
| Floating page card | [built-card-1280.png](built-card-1280.png) | [built-card-390.png](built-card-390.png) |
| Home's source cards | [built-home-1280.png](built-home-1280.png) | [built-home-390.png](built-home-390.png) |
| The destination, passage lit (a knowledge base page's Published side) | [built-destination-1280.png](built-destination-1280.png), dark [built-destination-dark-1280.png](built-destination-dark-1280.png) | [built-destination-390.png](built-destination-390.png) |

Browser proof: `app/apps/desktop/scripts/web-e2e-ask-citations.mjs`. It covers hover, Tab/Enter/arrows/Esc, a
click and a tap through to the page, the block id that is gone (found by its heading), a section that no longer
exists (the page opens at its top, with no error), a page cited whole (no popover), the open page's own parts,
reduced motion, and the 390 px taps.

## Parity list

### Option B (`option-b.png`)

| # | Mockup element | Status |
|---|---|---|
| 1 | Chips and cards as today, one per page, nothing new at rest | Built. No new colour, badge or banner |
| 2 | Hovering a chip shows a popover over the answer, never over the other chips | Built. It opens above the first row of chips, inside the rail or the card (`popoverPosition` bounds), and below only when there is no room above |
| 3 | Popover head: page name, approved shield, folders ("HR · Policies") | Built. The name is the filename stem and the folders come from the citation's `relPath` |
| 4 | Each section: "#", its heading trail without the page title, a two-line quote | Built. The first `headingPath` segment (the server's title) is dropped. Long names are cut with an ellipsis |
| 5 | Foot "Approved version · click a section to jump there" | Built. A page read as live text says "Click a section to jump there" |
| 6 | A click on the chip itself goes to the best section | Built (the server's first passage) |
| 7 | A click on a section goes to that section | Built |
| 8 | A page cited whole has no popover; a click opens it at the top | Built |
| 9 | Keyboard: focusing a chip shows the popover; arrows walk it | Built. Tab focuses the chip and shows it. Enter, Space or Down moves into the list (`role="menu"`). Up and Down wrap, Home and End jump, Esc closes and gives focus back, Tab leaves |
| 10 | Floating card: the popover opens upward near the card's foot | Built, inside the card |
| 11 | Phone: the first tap opens the sections in place under the chip, with a ⌃ on the chip; a tap on a section jumps | Built. **Differs:** the list takes its own line right after the tapped chip, so the chips after it in the same row move below the list. The mockup keeps that row's other chips above it. A second tap on the chip opens the page at its top, as the brief asked. The sheet steps aside when the jump is within the open page |
| 12 | Home: hovering a card shows "Sections used" with the page beside it, to the left of the card | Built. Below 700 px the list opens under the card |
| 13 | Dark | Built (theme tokens; checked with the system's dark mode) |

### After a click (`destination.png`)

| # | Mockup element | Status |
|---|---|---|
| 14 | The page opens scrolled so the section's heading sits just under the top bar | Built, with a difference. **Differs:** in the web app the page's head (cover, title, byline, the knowledge base step strip) stays above a body that scrolls in its own box. That is how the page column already works, and this change leaves it alone. So the heading lands at the top of the body, under the head, not right under the top bar |
| 15 | The passage lit in a soft accent wash with a bar on its left, fading over about 2 s | Built: lit at once, fading from 0.4 s to 2.2 s, then removed. **Differs:** the wash has square corners. It is drawn on the passage's lines as one gradient, so a line's corners cannot be rounded |
| 16 | Found by `blockId`, else the heading trail, else the page's top | Built (`locateSection`). The passage is lit only while its text is still on the page (matched by the excerpt). A changed passage scrolls to its heading, unlit |
| 17 | A section that no longer exists: the page opens at its top, with no error or toast | Built |
| 18 | Knowledge base pages open on the side the reader sees; the jump works on that side's text | Built: the Published side gets the same jump |
| 19 | Reduced motion: the wash shows and goes without a fade | Built |
| 20 | The Ask stays where it was | Built for the rail. The floating card closes on a note change, as it always has |

### Beyond the mockup

- **The open page's own sections.** The brief asked for these, and option B leaves them out (the open page is not
  listed as a source). When the answer cites sections of the page you are on, a quiet "On this page · 2 parts used"
  chip comes before "Also looked at". Its popover lists them, and a section scrolls within the page.
  **Known gap:** today's server sends the open note whole and cites it by its source id, so its citation has no
  passages and this chip does not appear with real answers yet. The browser run proves it with a scripted answer.
  Making it real would mean sending the open note as passages, which changes the prompt, so it is out of scope here.
- **The excerpt contract** (`@noam/contracts/excerpt`) is shared by the server, which cuts the excerpt, and the
  web, which matches a block's text against it to light the passage.
- **Ask on a selection** uses the same chips, so its "Used" chips get the sections too. The selection box and the
  floating card treat the portalled popover as inside themselves (`inSourceSections`), so a click there is not an
  outside click.
- **The jump never moves the caret or the selection**, so a teammate sees nothing. It keeps scrolling to the
  section for up to 1.2 s while images and tables take their height, and stops as soon as the reader scrolls,
  types or touches the page.
