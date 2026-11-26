# Space settings › Knowledge base

Picked option B, "Plain settings" (`kb-settings-optB.png`, and `kb-settings-optB-advanced.png`
with Advanced open). For now Space settings shows only the Knowledge base tab; General and
Members get their own mockups and pick later.

Built: `app/apps/desktop/src/web/KnowledgeBaseSettingsPage.tsx` (every decision in the pure
`kbSettingsModel.ts`), server `GET|PUT /api/knowledge-bases/:folderId/settings` and the MCP
tools `get_knowledge_base_settings` / `update_knowledge_base_settings`. Browser proof:
`app/apps/desktop/scripts/web-e2e-kb-settings.mjs` (demo seed: the People department's
knowledge base, signed in as its steward). The screenshots in `built/` come from that run.

## Parity list

| Mockup | Built | Notes |
| --- | --- | --- |
| Breadcrumb "Deal desk / Space settings", H1 "Deal desk settings" | Built | Named after the team, or the company for the company's knowledge base. |
| Tabs General · Members · Knowledge base | Knowledge base only | Picked: the other two are mocked and picked later. |
| Reviewers: "Deal desk leads · 2" chip + "+ Add" | Built | The default chip is the team's leads (its department's stewards), else "Workspace owners and admins". "+ Add" searches people and groups in the directory; adding replaces the default, removing the last one goes back to it ("Use the default" too). |
| Who can read published pages: "Everyone at Demo Co" | Built, company only | "Only <team>" is drawn but disabled ("coming soon"): team-only reading is the follow-up PR. |
| Who can write drafts: "Everyone on Deal desk" | Built | Also "Only reviewers" and "Anyone who can edit it". It only narrows who may edit; owners, admins and reviewers are never capped. |
| Re-check pages every: 6 months | Built | Count + days / weeks / months / years, 1 day to 10 years. A bad number says why and blocks Save. |
| Advanced (closed by default) | Built | Closed summary reads "overdue pages, rules for one page type or one page", since two reviewers are not offered yet. |
| Reviewers needed to publish | Deferred | Stored by the server (`reviewersRequired`) but not offered until publishing enforces it (follow-up PR, in the approvals route). |
| When a page is overdue for a re-check | Built | "Show it with an Overdue label" or "Hide it from Ask and agents" (web search is a person's own read and keeps it). |
| Different rules for a kind of page (Page type · Re-check · To publish · Edit) | Built without "To publish" | Add, edit, remove inline. A page's kind is its `type` property. The "To publish" column comes with two reviewers. |
| Rules for a single page: "2 pages have their own rule" + View pages | Built | Counts and lists the pages with their own rule that you can open; set from the page's own Verification window. |
| Save | Built | Explicit Save sends the whole settings; disabled until something changed. Shows "Saved." or the server's refusal, and who last changed them. |
| "Space settings" row at the foot of the sidebar | Moved to the space menu | Since #129 settings are never a sidebar row: "Space settings" sits in the space menu, above Settings, for whoever manages the space's knowledge base. |
| Sidebar "Knowledge base" row and team folders | Not this page | The knowledge base page and team spaces are other threads' work. |
| Phone | Built | Rows stack below 700 px; no horizontal scroll at 390 px (`built/kbs-advanced-390.png`). |
