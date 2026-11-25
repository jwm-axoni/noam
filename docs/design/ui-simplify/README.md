# Web shell simplification mockups

The approved design for the browser app's shell: sidebar, the bar over the note, properties and the
side drawer.

On 2026-11-25 the owner picked **Option B, reference-style**, from three options. Option B is content
first, with chrome on demand: a flat sidebar with the vault switcher, New note and Search at the top;
one slim bar over the note (breadcrumb, edited time, ⋯); frontmatter shown as one row of properties
instead of YAML; and the drawer collapsed to a three-icon rail (History, Access, People) that opens one
slim panel. The Access panel covers this note only, with the vault-wide setting behind "Change…".

| Mockup | What it shows |
|---|---|
| [option-B.png](option-B.png) | A note with the properties row and the icon rail; the Access panel open from the rail; the empty state. |

## Built screenshots that match it

Taken from the real built web app (`app/apps/desktop/scripts/web-e2e.mjs` against a local server):

| Built screenshot | Matches |
|---|---|
| [built-note.png](built-note.png) | Option B, panel 1: sidebar, slim bar, properties row, rail |
| [built-access.png](built-access.png) | Option B, panel 2: the note-only Access panel opened from the rail |
