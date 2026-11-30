# Agent edits over MCP

An agent signs in with an agent token, reads a page and changes it through MCP, and the change lands in the page a person has open, live, as if a teammate typed it. A token scoped to read cannot write, and a verified page refuses an edit unless the agent says it means to send the page back to review.

## Sub-features

- `mcp-list` an agent token lists the tools (`tools/list`, pinned by `app/apps/server/tests/mcp-tool-inventory.test.ts`).
- `mcp-read` `read_note` returns the page's text, `revision`, `permission` and `locked`.
- `mcp-write-live` `append_note` / `edit_note` change the page, and an open browser shows it without a reload.
- `mcp-reader-refused` a `reader` token's write is refused with nothing stored.
- `mcp-verified-lock` a verified page (`locked: true`) refuses a write without `editVerified: true`.
- `mcp-stale-revision` a write with an old `expectedRevision` is refused.

## How to get to it (user POV)

- An admin makes an agent token (Settings › Service identities, or `POST /api/mcp/tokens` with `kind: "agent"`), and the agent's tool calls `POST /api/mcp`.
- A person connects their own AI tool from Your settings › Connections (OAuth); that path is not covered here.

## Driving it with mcp.mjs and journey-agent-edit.mjs

Preconditions:

- `doctor.sh` all OK on a demo-seeded instance.
- The seeded agent "Docs steward" exists (the demo seed adds it).

- **The whole journey.** Run `node .claude/skills/verify-noam/scripts/journey-agent-edit.mjs`. It opens `Engineering/Projects/Mobile app beta.md` as the owner, checks a `reader` token can read the note and that its `append_note` comes back as the "read-only for you" tool error with no new row in `doc_updates`, appends a unique `Agent check <id>` line with an `editor` token, and requires the line in `.web-note .cm-content` without a reload, a new `doc_updates` row and the line in `read_note`. Exit 0 and `"result":"pass"` on its last line; `agent-edit-1-before.png` and `agent-edit-2-after.png` in the evidence folder.
- **List the tools.** Run `node .claude/skills/verify-noam/scripts/mcp.mjs tools/list`. The response's `result.tools` holds the tools the inventory test pins.
- **Read a page.** Run `node .claude/skills/verify-noam/scripts/mcp.mjs read_note '{"docId":"<id>"}'`. `result.content[0].text` is JSON with `relPath`, `content`, `revision`, `locked`.
- **Verified lock.** Read `HR/Policies/Remote work.md` (`locked: true`), then `append_note` on it without `editVerified`. The answer is a tool error naming `editVerified`, and the page is unchanged.
- **Stale revision.** `read_note`, change the page another way, then `edit_note` with the first `revision` as `expectedRevision`. Refused, nothing written.

## Gotchas

- **Managed-space taint.** A token that reads a page in a managed space (HR, Legal in the demo) is tainted for 30 minutes and every write outside that space is refused with `egress_blocked: managed_taint`. `mcp.mjs` keeps one token per `VERIFY_NOAM_MCP_LABEL`; a write journey takes a fresh label (the journey script does).
- Most HR and knowledge base pages are verified, so a write to them is refused until `editVerified: true`, which also sends the page back to review. Write journeys use an unverified page (`Engineering/Projects/*`, except `Website redesign` and `Benefits portal refresh`, which are verified).
- Tool errors come back as HTTP 200 with `result.isError: true`, not as JSON-RPC errors. `mcp.mjs` exits 1 on either.
- New user tokens are retired (`410 user_tokens_sunset`); mint `kind: "agent"` with a `participantId`.
