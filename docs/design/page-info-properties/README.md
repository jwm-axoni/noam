# Page info and expandable Properties mockup

The approved design for the web note's Page info panel (the rail's fifth tool) and its Properties,
picked by the owner on 2026-11-25 as part of the web parity picks ("Note info": outline and linked
pages, and expandable Properties).

| Mockup | What it shows |
|---|---|
| [mockup-properties-page-info.png](mockup-properties-page-info.png) | Page info open on the right ("On this page" outline, "Linked from" cards); Properties expanded as a table with a date picker; the collapsed row with Expand at the bottom. |

## Built screenshots that match it

Taken from the real built web app against a local server.

| Built screenshot | Matches | Run |
|---|---|---|
| [built-page-info.png](built-page-info.png) | The right-hand Page info panel | `scripts/web-e2e-info.mjs` (#104) |
| [built-properties-collapsed.png](built-properties-collapsed.png) | The collapsed row, ending in Expand | `scripts/web-e2e-props.mjs` |
| [built-properties-expanded.png](built-properties-expanded.png) | The expanded table, header, Show as YAML and date picker | `scripts/web-e2e-props.mjs` |
| [built-properties-phone.png](built-properties-phone.png) | The expanded table and picker at 390 px | `scripts/web-e2e-props.mjs` |

Not built yet: Linked from's context sentence (the backlinks endpoint returns none), and the coloured
Type/Status chips, owner avatar and related-page chips (they need the typed catalog on the web).
