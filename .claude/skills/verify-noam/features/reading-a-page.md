# Reading a page

A person signs in, lands on Home, and opens a page. The page shows its title, the owner's byline with its verification state, its properties, and its text, and the same screen holds up at phone width and in dark mode.

## Sub-features

- `read-sign-in` the sign-in card signs a demo account in and lands on `/v/demo-vault`.
- `read-open` a page opens at `/v/demo-vault/n/<docId>` with its text in the editor.
- `read-byline` a verified page shows "By <owner> · Verified"; an unverified one shows no Verified mark.
- `read-four-ways` the page at 1280 and 390 px, light and dark, with no layout problem and no sideways scroll.
- `read-member` a plain member sees the same page when the workspace shares it, and does not see a My notes page of someone else.

## How to get to it (user POV)

- Go to the server's address, sign in, pick a page from a list in the sidebar (Types, All notes, a Filter) or from Search (Ctrl K).
- Follow a shared link to a page.

## Driving it with drive.mjs

Preconditions:

- `doctor.sh` all OK on a demo-seeded instance.

- **Open a verified page, four ways.** Run `node .claude/skills/verify-noam/scripts/drive.mjs --note "HR/Policies/Remote work.md" --wait ".web-note .cm-content"`. Exit 0; four screenshots `remote-work-{1280,390}-{light,dark}.png` show the title "Remote work", "By Priya Nair" and "Verified".
- **Open an unverified page.** Run `drive.mjs --note "Engineering/Projects/Mobile app beta.md" --only 1280-light`. The byline has no "Verified".
- **As a member.** Run `drive.mjs --note "HR/Policies/Remote work.md" --as diego@testorg.demo --only 1280-light --allow 403`. The page opens and its text matches the owner's. Note what the member does not get that the owner does.
- **Someone else's My notes.** Look up a note under `My notes - Demo Owner/` and run `drive.mjs --note "<that path>" --as diego@testorg.demo --only 1280-light`. The page must not show the note's text.
- **Proof.** The JSON line's files and hashes, plus the screenshots read by eye.

## Gotchas

- A member's screens make a few owner-only reads that answer 403 by design (Sources, for one: the section is then left out). Pass `--allow 403` for a member and say so in the proof; never for the owner.

- Without `--wait`, `drive.mjs` waits 2.5 s and then for any "Loading…" to clear. Pass the selector you are proving.
- The title is the file name, not the frontmatter `title:` (deliberate; see CLAUDE.md).
- Home has no last-opened note on a fresh seed; a page opened once becomes where `/` lands for that browser profile. `drive.mjs` uses a fresh profile each time.
