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
| Ask on this Mac card | PR 3 |
| Disconnect | Asks first in the row, then signs the tool out of this workspace only |
