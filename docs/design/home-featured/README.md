# Home: option A, Featured pages and News

The owner picked **homepage option A**: under the banner (with its Ask box) and the "Find your way" link
tiles, Home shows admin-picked **Featured** cards with a cover picture, then a **News** list. The old
"What's new" feed moved off Home to its own **Recent changes** page, reached by one quiet link. For editing,
the owner picked **Edit home option A, tabs**: the Edit home panel has Banner / Links / Featured / News tabs
and one Save. News replaces the old Announcement tab.

Agents can make the same changes. The server has six MCP tools (`read_home`, `feature_page`,
`unfeature_page`, `post_news`, `edit_news`, `remove_news`) for owners/admins and the agent tokens they mint.
A service identity and the Ask can't use them, and a run that has read a managed space can't post or edit
news. MCP writes and the panel's Save take the same per-workspace lock, and each Save carries the `updatedAt`
the panel opened with, so a Save never silently undoes an agent's post: it gets a 409 `home_changed`, says so
in plain words, and closing the panel reads Home again.

The on-screen decisions are in pure models: `app/apps/desktop/src/web/homeModel.ts` (cards, news rows,
Recent changes rows) and `homeEditModel.ts` (the panel's draft and its PUT). The components are
`HomePage.tsx`, `HomeSections.tsx` and `HomeEditor.tsx`. Server: migration 049, `src/portal/featured.ts`,
`src/portal/settings.ts`, `src/portal/mcp.ts`, `src/http/routes/home.ts`.

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [mockup-home-optA-featured-news.png](mockup-home-optA-featured-news.png) | Home: banner, Find your way, three Featured cards, News, the Recent changes line |
| [mockup-editor-optA-1-featured-tab.png](mockup-editor-optA-1-featured-tab.png) | Edit home, Featured tab: search to add, the ordered list, "4 of 6" |
| [mockup-editor-optA-2-news-tab.png](mockup-editor-optA-2-news-tab.png) | Edit home, News tab: the post box and the posts list |
| [mockup-shared-1-all-news.png](mockup-shared-1-all-news.png) | All news page |
| [mockup-shared-2-recent-changes.png](mockup-shared-2-recent-changes.png) | Recent changes page (the old feed) |
| [mockup-shared-3-phone.png](mockup-shared-3-phone.png) | Home at phone width |

## Built screenshots and side-by-sides

Taken from the real web app served by the server, against the demo seed (which now writes three Featured
pages and three News posts), signed in as the demo owner. Every screenshot in the browser run passed the
shared layout check (`app/apps/desktop/scripts/web-e2e-layout.mjs`).

| Screen | Built | Side by side (mockup left, built right) |
|---|---|---|
| Home, 1280 px | [built-A-home-1280.png](built-A-home-1280.png) | [home-optA-sbs-1280.png](home-optA-sbs-1280.png) |
| Edit home, Featured tab | [built-A-1-featured-tab-1280.png](built-A-1-featured-tab-1280.png) | [home-editor-optA-1-featured-tab-sbs-1280.png](home-editor-optA-1-featured-tab-sbs-1280.png) |
| Edit home, News tab | [built-A-2-news-tab-1280.png](built-A-2-news-tab-1280.png) | [home-editor-optA-2-news-tab-sbs-1280.png](home-editor-optA-2-news-tab-sbs-1280.png) |
| All news | [built-shared-1-all-news-1280.png](built-shared-1-all-news-1280.png) | [home-shared-1-all-news-sbs-1280.png](home-shared-1-all-news-sbs-1280.png) |
| Recent changes | [built-shared-2-recent-changes-1280.png](built-shared-2-recent-changes-1280.png) | [home-shared-2-recent-changes-sbs-1280.png](home-shared-2-recent-changes-sbs-1280.png) |
| Home, 390 px | [built-shared-3-phone-390.png](built-shared-3-phone-390.png) | [home-shared-3-phone-sbs-390.png](home-shared-3-phone-sbs-390.png) |
| All featured pages ("See all") | [built-shared-see-all-featured-1280.png](built-shared-see-all-featured-1280.png) | no mockup; the owner picked option A, its own page, with the same cards as Home |

`app/apps/desktop/scripts/web-e2e-home.mjs` drives the whole flow on the review seed: an empty Home for an
admin, adding and ordering Featured pages, posting news, the 409 when Home changed underneath, the three
sub-pages, a deleted featured page, dark mode and phone width.

## Parity list

### Home (`mockup-home-optA-featured-news.png`)

| # | Mockup element | Status |
|---|---|---|
| 1 | Banner with title, message, Ask box | Built (already on Home, unchanged) |
| 2 | "Edit home" button on the banner | Built. It reads "Set up Home" on a Home nobody has saved |
| 3 | Find your way link tiles | Built (unchanged). **Deviation:** the mockup's separate "Edit links" button is left out; the banner's Edit home opens the same panel on Links. A Home with no links shows "Add links" to admins |
| 4 | Featured heading with "See all ›" | Built; See all opens `/v/:vault/featured` |
| 5 | Three cards: cover picture, "Featured" pill, title, two-line excerpt | Built. A cover is the page's own `noam_cover` (a built-in cover or an uploaded image); a page with no cover gets a plain colour |
| 6 | Card footer: owner avatar, team, Verified | Built. The avatar is the owner's initials in their participant colour. **Deviation:** "team" is the page's top-level folder. Verified shows only while the live text is the approved text |
| 7 | A page the reader can't open | Built: never drawn (the server sends only its ids) |
| 8 | News heading with "All news ›" | Built; opens `/v/:vault/news` |
| 9 | News rows: icon tile, title, "News · team · date" | Built. The latest three are on Home; a row with a link opens it |
| 10 | Quiet line "Every page change … lives in Recent changes ›" | Built, with the mockup's second sentence |
| 11 | No change feed on Home | Built |
| 12 | Empty sections for an admin | Built beyond the mockup: "Feature a page" and "Post news" buttons open the panel on that tab. Other readers see a short empty line |

### Edit home, Featured tab (`mockup-editor-optA-1-featured-tab.png`)

| # | Mockup element | Status |
|---|---|---|
| 13 | Tabs Banner / Links / Featured / News | Built |
| 14 | Hint text | Built |
| 15 | Search box with suggestions | Built: pages of the open workspace, names starting with the query first; Enter adds the first |
| 16 | "On Home now · 4 of 6" | Built. The server caps Featured at 6 to match |
| 17 | Rows: grip, number, thumbnail, name, team · Verified | Built. **Deviation:** drag uses the browser's own drag and drop; up/down buttons do the same from the keyboard |
| 18 | Remove (✕) per row | Built |
| 19 | Closing hint about drag and pages people can't open | Built |
| 20 | One Save for every tab | Built |

### Edit home, News tab (`mockup-editor-optA-2-news-tab.png`)

| # | Mockup element | Status |
|---|---|---|
| 21 | "New post" box: Title, Short text, From (team), Opens | Built. From lists the workspace's teams from Settings, Groups; Opens takes a page name or an https link |
| 22 | Hint under the box | Built. **Deviation:** it says "up to 1,000 characters", not the mockup's 300, so the Announcement each Home already had carries over as a post without being cut |
| 23 | Discard / Add post | Built. Editing a post turns them into Discard / Save post. Save refuses while the post box holds text that wasn't added |
| 24 | Posts list with Edit and ✕ | Built; an unsaved post says "Not saved yet" |
| 25 | Mockup copy "This replaces the old Announcement tab" | Left out: it explains the change to the reviewer, not to an admin |

### All news, Recent changes, phone

| # | Mockup element | Status |
|---|---|---|
| 26 | All news: breadcrumb Home › News, heading, lede, every post | Built |
| 27 | Recent changes: breadcrumb, lede, Everything / Verified / My teams tabs | Built (the old feed, unchanged in behaviour) |
| 28 | Rows "was verified / was updated / was created", Verified / Draft / Not verified badges | Built; an Automation's output shows the agent's name when one wrote it |
| 29 | Recent changes lede about the feed moving off Home | Left out: it describes the change, which a reader doesn't need |
| 30 | Phone: cards scroll sideways, news below, short Recent changes line | Built. The Edit home button sits on the banner's right so it never covers the title |

### Deferred or not built

- **Who may post.** Only owners/admins (and their agent tokens) post news or feature pages. That is the
  default the brief set, not yet confirmed. Letting team members post to their own team would need a new rule
  on the server and the panel.
- **Image covers** draw through the workspace's attachment list, so an image a reader cannot read shows the
  plain colour instead.
- **No MCP screen.** The six tools are server only; nothing in the app lists what an agent posted beyond the
  post itself.
