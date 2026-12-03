# Meaning search settings (issue #201)

Picked by the owner: **option B, a fifth "Search index" tab inside Settings › System**, plus the **Index
progress bar from option A**. The Settings list keeps its rows (System stays one row). Built
screenshots: `built-*.png` (1280 and 390 px; light, plus dark for the first run and the finished
state; `-lower` shots show the cards below the fold, since the page scrolls inside its column).
Browser proof: `app/apps/desktop/scripts/web-e2e-search-index.mjs` (demo seed, a stand-in
OpenAI-compatible endpoint on loopback, and the real server and worker).

Code: `app/apps/desktop/src/web/SearchIndexTab.tsx`, decisions in the pure `searchIndexModel.ts`
(tested in `__tests__/searchIndexModel.test.ts`). Server routes: `GET/PUT
/api/orgs/:orgId/embeddings/settings`, `GET …/embeddings/status`, `GET …/system/passage-index`,
`POST …/system/passage-index/backfill`.

## Who sees what

- Workspace owners and admins always get the tab, and always choose the workspace's provider.
- The counts (progress bar, the four stats, the per-collection table) cover every page on the
  server, so they need a SERVER admin (`SYSTEM_ADMIN_EMAILS`, or a server holding one workspace).
  Anyone else gets the provider card and a plain note where the counts live, never an error. The
  generic "you can still see the audit log" note is not shown on this tab.
- Members get no System row; the routes refuse them (403).

## Parity list

| Picked item | State |
|---|---|
| A fifth tab, "Search index", in Settings › System; the Settings list unchanged | Built. "Search" at 390 px; all five tabs fit with none cut off (the run checks it) |
| Header status pill: Active · pgvector, Not configured, Paused · Nd grace, Re-indexing, Keyword only · no pgvector, error | Built. The error pill reads "Needs attention"; "Off" when an embedder is chosen but paused past its grace |
| Provider selector: Off · Built-in local · External | Built (segmented, `role="radiogroup"`) |
| Built-in local: runs on this server's CPU, air-gapped, allowed in every managed space; explained and blocked where it can't run | Built. With several built-in models a picker shows; with `localModelSupported` false it says so and Save refuses |
| External: Endpoint URL, Model (checked against the Egress allowlist and managed spaces), API key, Save | Built. The key is a password field; with a stored key the placeholder says it is kept, "Remove the stored key" clears it, and a new address warns that the stored key will not follow it |
| First-run notice: nothing is embedded until an admin picks a provider | Built |
| Confirm before switching provider, model or endpoint (re-embeds everything; keyword-only until done) | Built with `ConfirmWindow`; only when there are vectors at stake (on, or paused inside the grace period). An external switch also names the host passages go to |
| Confirm before turning off, with the grace days | Built. The time comes from the server (`purgeGraceHours`, new in the settings answer) and is never rounded up: whole days ("7 days"), else exact hours ("36 hours") |
| Grace-period banner with days left and one-click Resume | Built |
| No-pgvector notice in plain words | Built. Shown whether or not meaning search is on |
| `lastError` in plain words, never a code | Built for every code the worker and the save path produce; anything unknown gets one plain line. After `dimension_mismatch` (the endpoint's vectors changed size) Save stays on with the form unchanged and sends `dim: null`, so the server learns the size again and re-embeds |
| Index progress: "<embedded> / <total> passages (<pct>%)", Re-index, bar, "<pending> pending · <egressBlocked> keyword-only (egress) · <failed> errors", "MCP: get_index_health" | Built. The percent rounds down, so only a finished index reads 100% |
| Stat strip: Embedded, Pending, Egress-skipped, Vector store (pgvector / Missing) | Built |
| Per-collection backfill table with Re-index all. The mockup drew embedded / total passages per collection | **Differs.** Each row shows the collection's name, its passages in the index and its pages ("8,397 passages · 6,100 pages", from `/system/passage-index` `chunks` and `notes`), a chip for the passage backfill job (Indexing N% is pages processed / total, then Queued, Failed, Not indexed or Indexed) and its last error in plain words. A finished job reads Indexed only when no page failed and every page has passages: with failed pages it is Failed and the error says how many ("3 pages couldn't be split into passages"), with pages missing it is Not indexed (#253; `built-partial-before/after-*.png`). Embedded / total passages is NOT shown per row: that endpoint's per-collection `embeddedChunks` counts any stored vector, not only the active model's, so it could overstate; the workspace-wide embedded / total of the active model is the Index progress bar above. The column says "Collection", since a workspace can hold more than one and "vault" is never on screen |
| Live updates | Built: while a re-embed, pending or retrying passages, or a backfill is moving, the tab reads again 5 s after the last read settled (never overlapping a slow one), and stops when it settles. With the counts hidden it follows the settings alone |

## What the browser run proves

First run without pgvector (the notice, "Missing", then "Keyword only · no pgvector" once turned on),
pgvector installed halfway, External saved with no confirm, the key stored encrypted and never
returned, the bar and stats moving, egress-skipped passages counted, Keep and Switch on the model
confirm, a refused key in plain words and cleared by a new one, the off confirm with 7 days, the
paused banner and Resume, "Active · pgvector" once everything is embedded, the workspace-admin view,
and a member refused. Zero page, console or layout errors.

Not covered by the run: the built-in local model is shown but not saved (saving downloads its weights),
and a stored key the server can no longer decrypt (unit-tested words only).
