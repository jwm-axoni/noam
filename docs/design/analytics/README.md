# Page and usage analytics

Picked 2026-11-29: **option B for the page** (an Activity tool in the note rail, thumbs in the top bar) and
**option A for the admin view** (one Settings › Usage page, counts only). Mockups: `mock.html`, `optA-*.png`,
`optB-*.png`. Built screenshots: `built-*.png`; side by sides: `sbs-*.png`. Browser proof:
`app/apps/desktop/scripts/web-e2e-analytics.mjs` (demo seed).

## Privacy

- Counts (views, people, helpful) are shown to everyone who can read the page.
- Who viewed, and the notes left with a "no", go only to the page's creator and workspace owners/admins.
- Usage is owner/admin only, names no person, and lists only pages that admin can open. Every person's
  My notes is one "My notes" row.

## Parity list

| Mockup item | State |
|---|---|
| Thumbs up / down in the note top bar, same thumb again takes it back | Built |
| "What was missing?" box after a no, optional, Skip / Send | Built |
| Activity: Last 30 days views, people, helpful, bar chart | Built |
| Activity: Who viewed (lock, owner and admins), avatars + "+N" | Built |
| Activity: Recent activity (edits, comments, agent reads) | Built |
| Activity: Feedback notes | Built |
| Activity as a tab beside Info / History | Built as a rail tool (the web has no tab strip; each panel is a rail tool) |
| "Verified by" in Recent activity | Deferred (the byline badge shows it) |
| Usage: four tiles, active people per day, spaces, most viewed, needs attention | Built |
| Usage: 7 / 30 / 90 days, Download CSV | Built |
| Needs attention "Searched a lot, few views" | Missing (no search log is kept) |
| A thumbs-down note landing in the owner's Inbox | Deferred |
| Phone (390 px) | Built: Usage stacks, thumbs stay in the top bar |
