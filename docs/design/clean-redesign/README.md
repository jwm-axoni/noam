# Clean redesign mockups

Design mockups for a cleaner Noam UI: flat dark surfaces, hairline seams, plain headings, a 17px body,
and an Ask (AI) panel whose edits land through the existing suggestion/review loop. They were made on
2026-10-04 and are not implemented yet.

The redesign **retunes the Graphite palette Noam already ships** (`app/apps/desktop/src/styles/theme-presets.css`)
rather than adding a new theme. Every existing capability (all 12 dock panels, workflows, properties, the
19 settings sections) has a place in it, and the "Where every feature lives" board maps each one. The only
new feature is the Ask panel, and its ⌘J shortcut is a proposal.

Live, editable canvas: https://claude.ai/artifact/Yay4hj5XRkd3qVGV4wuNfy (private to the owner).

## What's in this folder

- `png/` is a rendered screenshot of every board, checked at its exact frame size.
- `html/` holds standalone HTML for every board. Open one in a browser (fonts load from Google Fonts).
- `source/` has the design-canvas sources (`*.dc.html` + `canvas.json`) the live canvas is built from.
  Edit these and republish, then regenerate `html/` and `png/`.

Names, emails and server URLs in the mockups are placeholders.

## Boards

### The core idea

| Board | Size | Screenshot | Open in browser |
|---|---|---|---|
| Noam window, Graphite | 1440×900 | [png](png/Main.png) | [html](html/Main.html) |
| Ask panel close-up | 420×900 | [png](png/AIPanel.png) | [html](html/AIPanel.html) |
| Inline suggestion + toolbars | 760×560 | [png](png/Suggestion.png) | [html](html/Suggestion.html) |
| How an AI edit lands | 1100×560 | [png](png/Flow.png) | [html](html/Flow.html) |
| Token changes | 1940×860 | [png](png/Tokens.png) | [html](html/Tokens.html) |
| Where every feature lives | 1940×860 | [png](png/Everything.png) | [html](html/Everything.html) |

### Getting in: sign in, vaults, home

| Board | Size | Screenshot | Open in browser |
|---|---|---|---|
| Sign in | 1440×900 | [png](png/SignIn.png) | [html](html/SignIn.html) |
| Sign-in states: server, invite, reset | 1440×640 | [png](png/AuthStates.png) | [html](html/AuthStates.html) |
| Vault picker | 1440×900 | [png](png/Vaults.png) | [html](html/Vaults.html) |
| Vault picker states | 1440×400 | [png](png/VaultStates.png) | [html](html/VaultStates.html) |
| Vault home (no note open) | 1440×900 | [png](png/Home.png) | [html](html/Home.html) |

### Settings, every section

| Board | Size | Screenshot | Open in browser |
|---|---|---|---|
| Settings · General (local vault) | 1200×800 | [png](png/SetGeneral.png) | [html](html/SetGeneral.html) |
| Settings · Appearance | 1200×800 | [png](png/SetAppearance.png) | [html](html/SetAppearance.html) |
| Settings · Interface + Editor | 1200×800 | [png](png/SetInterfaceEditor.png) | [html](html/SetInterfaceEditor.html) |
| Settings · Vaults + Import/Export | 1200×800 | [png](png/SetVaults.png) | [html](html/SetVaults.html) |
| Settings · MCP | 1200×800 | [png](png/SetMCP.png) | [html](html/SetMCP.html) |
| Settings · Profile, Status, Notifications, Connection | 1200×800 | [png](png/SetAccount.png) | [html](html/SetAccount.html) |
| Settings · Members | 1200×800 | [png](png/SetMembers.png) | [html](html/SetMembers.html) |
| Settings · Access | 1200×800 | [png](png/SetAccess.png) | [html](html/SetAccess.html) |
| Settings · Versioning, Billing, Updates, About | 1200×800 | [png](png/SetBillingApp.png) | [html](html/SetBillingApp.html) |

### Workflows and properties

| Board | Size | Screenshot | Open in browser |
|---|---|---|---|
| Workflows view | 1200×800 | [png](png/Workflows.png) | [html](html/Workflows.html) |
| Workflow picker, prompts, failure, import | 1500×560 | [png](png/WorkflowDialogs.png) | [html](html/WorkflowDialogs.html) |
| Properties + note inspector | 1440×820 | [png](png/Properties.png) | [html](html/Properties.html) |
