# Sectioned sidebar mockup

The approved design for the web sidebar: Inbox and All notes as rows, then colourful collapsible
groups for Teams, Factories, Agents, Sources and Types above the folder tree, with a note list column
beside it (three columns: sidebar | list | note).

On 2026-11-25 the owner picked **layout A, three columns**.

| Mockup | What it shows |
|---|---|
| [picked-optA.png](picked-optA.png) | Desktop: every section open, the Policies type list in the middle column, one policy open. |

## Built screenshots that match it

Taken from the real built web app on the demo seed (`pnpm run seed:demo:reset`, which now includes
`scripts/demo/showcase.ts`), signed in as the demo owner:

| Screenshot | What it shows |
|---|---|
| [built-desktop-1440.png](built-desktop-1440.png) | Teams, Factories, Agents, Sources and Types open, Policies listed, one policy open. |
| [built-dark-1440.png](built-dark-1440.png) | The same in dark mode. |
| [built-phone-390.png](built-phone-390.png) | Phone: the sidebar sheet with every group collapsed, as it starts. |

## Not built yet (known gaps against the mockup)

- Agent status ("active" / "idle") and factory status ("3 to review", "running"): the server has no
  per-agent activity or per-factory review count in a list call yet.
- The Archive row and the Views section.
- Agent and source rows don't open anything yet (no agent or source page on the web).
- Sources are listed for owners and admins only, because `GET /api/sources` is admin-only.
- The source note reads "5m ago" (tooltip "Synced 5m ago"): the full phrase does not fit beside a name at this sidebar width.
- Agents and sources each use one shared icon; there are no per-section "+" buttons yet.
- The participant registry is fetched a second time for the sidebar (presence already reads it).
