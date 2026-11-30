# Connections: option B, one Connections page

The owner picked **Option B: one Connections page** for admins (Okta, account sync, Google, the Anthropic key,
company agents, each opening a setup drawer) and **Your settings › Connections** for each person's own AI
tools. For whose AI people may use, the owner then picked **option A: one company-wide choice** ("Only the
company's AI" or "The company's AI, and their own tools").

It ships in three pull requests:

1. **Your settings › Connections** (this one): the tools that act as you in this workspace, and copy-ready
   setup for Claude Code, Codex, Claude Desktop and any other MCP tool that signs in through the browser.
2. The admin **Connections** page, including the company-wide AI choice.
3. **Ask on this Mac**: let the Mac app's Ask run the person's own Claude Code or Codex.

## Your settings › Connections

`/v/:vault/settings/me/connections`, for everyone. The page is `app/apps/desktop/src/web/MyConnectionsPage.tsx`;
every word and decision is in the pure `myConnectionsModel.ts` (tests: `src/web/__tests__/myConnectionsModel.test.ts`).
It reads `GET /api/orgs/:orgId/connections/me` and disconnects with
`DELETE /api/orgs/:orgId/connections/me/{signin|token}/:id` (server `src/connections/mine.ts`,
`src/http/routes/my-connections.ts`, tests `tests/my-connections.test.ts`). Agents read the same list with the
MCP tool `list_my_connections` (read only).

## Mockups (picked)

| Mockup | What it shows |
|---|---|
| [optB-1-admin-connections.png](optB-1-admin-connections.png) | The admin Connections page (PR 2) |
| [optB-2-connect-okta-drawer.png](optB-2-connect-okta-drawer.png) | The Okta setup drawer (PR 2) |
| [optB-3-your-connections.png](optB-3-your-connections.png) | Your settings › Connections (this PR, and the Ask on this Mac card for PR 3) |
| [ai-policy-optA-1-one-company-choice.png](ai-policy-optA-1-one-company-choice.png) | Whose AI people can use, option A (PR 2) |
| [ai-policy-optA-2-what-people-see-when-off.png](ai-policy-optA-2-what-people-see-when-off.png) | What a person sees when own tools are off (PR 2) |

## Built screenshots

From the real built web app against the demo seed, signed in as the demo owner, by
`app/apps/desktop/scripts/web-e2e-connections.mjs` (which gives the owner a browser sign-in, a sign-in bound to
another workspace and an older personal token). Every screenshot passed the shared layout check.

| State | Screenshot |
|---|---|
| Connected + Add a tool, 1280 px | [built-your-connections-1280.png](built-your-connections-1280.png) |
| Disconnect asks first | [built-disconnect-confirm-1280.png](built-disconnect-confirm-1280.png) |
| Dark mode | [built-your-connections-dark-1280.png](built-your-connections-dark-1280.png) |
| 390 px | [built-your-connections-390.png](built-your-connections-390.png) |

## Parity list (optB-3)

| In the mockup | Built |
|---|---|
| Connections row under YOUR SETTINGS | Yes, with a plug icon, after Your helper |
| "Your own AI tools. They work as you and see only what you can see." | Yes |
| Connected card, one row per tool with name, dates and Disconnect | Yes. A sign-in shows "Signed in <day> · last active <ago> · works as you"; OAuth records no per-call use, so "last active" is its last token refresh |
| "Codex · token "laptop"" row | Older personal tokens show as "<name> · token <prefix>" with last use and when they stop working |
| "Claude Code · MacBook" (device name) | Not built: a browser sign-in only records the name the tool registered, not the device |
| "can read and edit" on a row | Replaced by "works as you": a tool gets exactly the person's own access |
| Add a tool: Claude Code, Codex, Claude Desktop and Cowork, each with Copy | Yes, with this server's real `/api/mcp` address |
| "Another tool · Create a token…" | Changed: personal tokens were retired (`410 user_tokens_sunset`), so the row gives the address for any MCP tool that signs in through the browser |
| NEW badges | Not drawn (they were mockup labels) |
| Ask on this Mac card | PR 3, see below |
| Disconnect | Asks first in the row, then signs the tool out of this workspace only |

## Admin Connections (PR 2): built screenshots

From `app/apps/desktop/scripts/web-e2e-admin-connections.mjs` (demo seed; it gives the owner a browser sign-in and a
member a personal token, and runs the server with no Ask key). Every screenshot passed the shared layout check.

| State | Screenshot |
|---|---|
| The page, 1280 px | [built-admin-connections-1280.png](built-admin-connections-1280.png) |
| Add API key | [built-admin-connections-key-drawer.png](built-admin-connections-key-drawer.png) |
| Set up company sign-in | [built-admin-connections-sso-drawer.png](built-admin-connections-sso-drawer.png) |
| Switching to the company's AI asks first | [built-admin-connections-confirm.png](built-admin-connections-confirm.png) |
| What a person sees then | [built-your-connections-locked-1280.png](built-your-connections-locked-1280.png) |
| Dark mode | [built-admin-connections-dark-1280.png](built-admin-connections-dark-1280.png) |
| 390 px | [built-admin-connections-390.png](built-admin-connections-390.png) |

## Parity list (optB-1, optB-2, ai-policy optA-1 and optA-2)

| In the mockup | Built |
|---|---|
| Connections row under SETTINGS, after Service identities | Yes, with the plug icon |
| Sign-in and people: Okta, Account sync (SCIM), Google Workspace, Email and password | Yes. The SSO card reads "Company sign-in (SSO)" until the server names its provider (`OIDC_DISPLAY_NAME`, e.g. Okta), then shows that name |
| Status pills (On / Off / Connected / Not set up / 2 live) | Yes, from the server's real state. SCIM says Connected once a sync token has been used, Waiting before that |
| Okta drawer step 1: redirect + tile addresses with Copy | Yes, this server's real addresses |
| Okta drawer step 2: paste domain, client ID and secret into the page | **Changed.** Sign-in is set when the server starts, so the drawer gives the four `OIDC_*` lines to set where Noam runs, then restart. Pasting them into the page needs sign-in reconfigured at runtime: a follow-up |
| Okta drawer step 3: Test sign-in | Shown once SSO is on; opens the sign-in in a new tab |
| "Next: Set up account sync ›" | Yes, opens Groups & departments (where sync tokens live) |
| Google Workspace Connect | A drawer like Okta's: the redirect to add, and `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` to set on the server |
| Email and password Manage | No button: it is always on and there is nothing to change here |
| Anthropic: Add API key | Yes, a drawer with one password field. Stored encrypted; only the last four characters are shown afterwards, with Replace and Remove. A key set on the server (`ASK_ANTHROPIC_API_KEY`) always wins, and the drawer says so |
| Company agents Manage | Opens Service identities |
| Whose AI people can use: two choices, Cancel / Save | Yes, same words |
| "You'll be asked to confirm" with counts | Yes: Save on "Only the company's AI" asks first with the live counts, then signs those tools out in the same step |
| What a person sees when it's off (optA-2) | Yes: the lock notice, and Add a tool greyed with "Not available in this workspace" and nothing to copy |
| NEW badges | Not drawn (mockup labels) |

## Ask on this Mac (PR 3)

The third card of Your settings › Connections, drawn only in the Mac app (a browser tab has no CLIs to run).
"Who answers when you Ask" picks The company's Claude, Claude Code or Codex. The choice is kept on this Mac
(`localStorage["noam.mac.askWith"]`). With Claude Code or Codex picked, a note's Ask (the rail, the floating
card and Ask on a selection) runs that CLI on this Mac through the classic app's local agent runner
(`src-tauri/src/agents.rs`, `lib/ask/localAgents.ts`): it reads the open note as the editor holds it, the
selection and the earlier turns, has every tool removed, and sends edits back as suggestions the person applies
exactly like the server's (the revision is the sha256 of the text the CLI read, so Apply refuses once the page
moves on). Nothing goes to the server's `POST …/ask`. "What changed since I last read it" still asks the
server, since it needs the server's read history; Home's Ask box stays the company's Claude (Home has no open
note). The workspace's policy wins: under "Only the company's AI" both CLIs are switched off with the reason,
and every Ask goes to the company's Claude whatever this Mac says. Code: `src/web/localAskModel.ts` (every
decision, pure; tests `src/web/__tests__/localAskModel.test.ts`), `src/web/localAsk.ts` (the choice, the Mac's
host, the hook), `AskShared.tsx useAskThreads` (the local branch), `MyConnectionsPage.tsx AskOnThisMacCard`.
No new agent tool: the choice is a per-device setting, and agents already reach the workspace over MCP.

Browser proof: `app/apps/desktop/scripts/web-e2e-mac-ask.mjs` (demo seed, a Tauri stand-in that finds Claude
Code only and answers like the CLI, the server run with no Ask key).

| State | Screenshot |
|---|---|
| The card, Claude Code picked, Codex not installed | [built-mac-ask-card.png](built-mac-ask-card.png) |
| A note's Ask answered by Claude Code on this Mac | [built-mac-ask-answer.png](built-mac-ask-answer.png) |
| Its change applied | [built-mac-ask-applied.png](built-mac-ask-applied.png) |
| Company AI only: the card locked, with the reason | [built-mac-ask-company-only.png](built-mac-ask-company-only.png) |

| In the mockup (optB-3, bottom card) | Built |
|---|---|
| "Ask on this Mac" with a "Mac app only" tag | Yes |
| "Who answers when you Ask" and its line | Yes, same words |
| Three choices: The company's Claude / Claude Code / Codex | Yes. A CLI not found on this Mac is switched off with "isn't installed on this Mac", and a note says Ask uses the company's Claude meanwhile, with Look again |
| (not drawn) what happens under company AI only | Both CLIs off, the company's Claude marked, and "<Workspace> uses company AI only, so Ask uses the company's Claude." |
| Pi | Not offered: the classic app can run it, the mockup draws two |

Known gaps: no Stop button for a running CLI answer (the web Ask has none; a run past five minutes is given up, though the CLI process itself is not killed); a managed space's note goes to a
person's own CLI like it reaches their own MCP tools today (the company-only policy is the admin's switch for
that); the run was proved against a stand-in, not the real Tauri app.
