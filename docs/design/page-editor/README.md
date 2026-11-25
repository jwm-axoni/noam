# Page editor mockups (S2b)

The approved design for the page editor: block handles, the insert menu, file cards and the related
records view.

On 2026-11-25 the owner picked **Option A, inline handles**, from three options. In Option A you hover a
block to get a drag handle and "+", "/" opens the insert menu inline, and related records show as a
compact inline table. On a phone you tap a block to get its handle and "+", and "+" opens an Insert below
sheet.

| Mockup | What it shows |
|---|---|
| [s2-pages-option-A.png](s2-pages-option-A.png) | Desktop, 1280×800: hover handles with the "Drag to move" tip, the open Insert block menu, the PDF card and the Governs table. |
| [s2-pages-phone.png](s2-pages-phone.png) | Phone, 390×844: a tapped block with its handle and outline, and the Insert below sheet. |

## Built screenshots that match it

The web e2e (`app/apps/desktop/scripts/web-e2e-s2b.mjs`) saves these from the real built app, at
deviceScaleFactor 2, as `s2b-built-*.png` in its `WEB_E2E_S2B_SHOTS` directory:

| Built screenshot | Matches |
|---|---|
| `s2b-built-hover.png` | Option A: the handles and the "Drag to move" tip |
| `s2b-built-menu.png` | Option A: the Insert block menu with the six kinds |
| `s2b-built-card.png`, `s2b-built-image.png` | Option A: the PDF card and an image block |
| `s2b-built-related.png` | Option A: the Governs table, with three records for the owner |
| `s2b-built-related-member.png` | Option A's note: a record the viewer can't read is absent, so a member sees two |
| `s2b-built-phone.png`, `s2b-built-phone-sheet.png` | Phone: the tapped block's handle and the Insert below sheet |

## Known differences

- The built PDF card shows the size and "PDF file". It has no page thumbnail, page count or "added by".
- The related table has no "All statuses" filter.
- The related header reads "3 related records", without the mockup's ", live". The rows are refetched when
  the note's relationships, the note list or window focus change, but nothing pushes them.
- On the web, the frontmatter shows as text above the body.

All names in the mockups are placeholders.
