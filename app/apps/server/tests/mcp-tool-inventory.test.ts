import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/mcp/tools.js";

/**
 * MCP tool inventory, asserted from source (CSO audit F10 + verification
 * checklist item 2). Any tool added, removed or re-annotated fails here, and so
 * does any new SQL write from `src/mcp/` into a grant/token/registry/settings
 * table. Read-only: this suite changes nothing under `src/mcp/`.
 */

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "mcp");

type Kind = "read" | "write" | "destructive";

/** The files a tools/call runs through: dispatch, tool bodies, service, doc writes. */
const DISPATCH_FILES = ["tools.ts", "service.ts", "protocol.ts", "doc-writer.ts"];

function classify(a: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined): Kind {
  if (a?.readOnlyHint) return "read";
  if (a?.destructiveHint) return "destructive";
  return "write";
}

describe("MCP tool inventory", () => {
  it("exposes exactly these 69 tools, classified by their annotations", () => {
    expect(Object.fromEntries(TOOLS.map((t) => [t.name, classify(t.annotations)]))).toEqual({
      list_vaults: "read",
      list_folders: "read",
      list_notes: "read",
      read_note: "read",
      read_approved_note: "read",
      search_notes: "read",
      query_knowledge: "read",
      create_note: "write",
      update_note: "write",
      append_note: "write",
      edit_note: "write",
      delete_note: "destructive",
      // A copy beside the original: read_note's gate, then create_note's.
      duplicate_note: "write",
      // A page's own icon and colour: edit_note's gate, a frontmatter edit.
      set_page_icon: "write",
      // One flat frontmatter property (a board's card move, a table's cell):
      // edit_note's gate, a minimal span edit.
      set_page_property: "write",
      // Database pages: a page whose frontmatter says it shows the pages of one
      // type as a list, a table or a board. create_note's gates / edit_note's.
      create_database: "write",
      update_database: "write",
      // Relationships: the properties of a page whose values are links to
      // other pages. One read (read_note's gate), two minimal list edits
      // (edit_note's gate); taking a page out removes a link, never a page.
      list_relationships: "read",
      add_relationship: "write",
      remove_relationship: "write",
      create_folder: "write",
      delete_folder: "destructive",
      move_note: "write",
      move_folder: "write",
      // S2a block tools: one read (same gate + budget as read_note) and two
      // writes (same edit gate as edit_note). None is destructive-annotated:
      // `edit_block`'s delete removes one block, like `edit_note`'s delete.
      list_blocks: "read",
      edit_block: "write",
      anchor_block: "write",
      // S4a factories: submit + inspect. Review is deliberately NOT a tool (a
      // person approves, over HTTP). Submitting is a write that never touches
      // a note: it enqueues a request row (idempotent with idempotencyKey).
      list_factories: "read",
      submit_factory_request: "write",
      get_factory_request: "read",
      // Inline comments (migration 044): one read, three writes that never
      // touch the note's markdown (rows in comment_threads/comments).
      list_comments: "read",
      add_comment: "write",
      reply_comment: "write",
      resolve_comment: "write",
      // The company Home page (migration 049): one read, five owner/admin
      // writes to the org_home row (never a note's markdown).
      read_home: "read",
      feature_page: "write",
      unfeature_page: "destructive",
      post_news: "write",
      edit_news: "write",
      remove_news: "destructive",
      // Knowledge bases (migration 046): a listing, and Submit for review.
      // Verifying is deliberately NOT a tool: agents never verify.
      list_knowledge_base: "read",
      submit_for_review: "write",
      // Team tree (migration 048): read the tree, and an admin's fix to one
      // team's place. Neither moves access (a team space is a filter).
      list_teams: "read",
      set_team_placement: "write",
      list_space_admins: "read",
      add_space_admin: "write",
      remove_space_admin: "destructive",
      // Knowledge base settings (migration 047): the same read and write as
      // the web's Space settings, gated on managing the knowledge base.
      get_knowledge_base_settings: "read",
      update_knowledge_base_settings: "write",
      // Saved filters (migration 052): a person's own named lists of pages.
      // Rows in saved_filters only; a filter is a view and changes no page.
      list_filters: "read",
      save_filter: "write",
      delete_filter: "destructive",
      // Page types (migration 053): a type is its set of properties. Rows in
      // page_types only; saving or deleting one changes no page's text.
      list_types: "read",
      save_type: "write",
      delete_type: "destructive",
      // The Inbox (migration 054): a person's new pages with no type. Filing
      // writes `type:` into the page; leaving one unfiled is a row in inbox_dismissals.
      list_inbox: "read",
      file_page: "write",
      // System health (migration 056): read-only, for IT. No secrets, no page text.
      get_system_health: "read",
      list_system_problems: "read",
      list_admin_audit: "read",
      // Search index health (passage index + meaning search, issue #201): counts and codes only.
      get_index_health: "read",
      // Page and usage analytics (migration 055): counts and the caller's own
      // helpful vote; no page text, names only for a page's owner or an admin.
      get_page_activity: "read",
      get_usage_report: "read",
      rate_page: "write",
      // Your settings › Connections: the AI tools connected as the person. Read only.
      list_my_connections: "read",
      // Admin Connections: whose AI people can use. Switching to company_only signs tools out.
      get_ai_settings: "read",
      set_ai_policy: "destructive",
      // Renaming verified pages (migration 059): one space's choice, rows in space_rename_review only.
      get_rename_review: "read",
      set_rename_review: "write",
    });
    expect(TOOLS).toHaveLength(69);
    // No tool claims to be both read-only and destructive.
    expect(TOOLS.filter((t) => t.annotations?.readOnlyHint && t.annotations?.destructiveHint)).toEqual(
      [],
    );
  });

  it("no src/mcp SQL writes grants, registry rows, membership, join codes or billing", () => {
    const WRITE =
      /(INSERT INTO|UPDATE|DELETE FROM)\s+"?(shares|mcp_tokens|mcp_token_scopes|mcp_audit|participants|member|org_join_codes|subscriptions)\b/g;
    const matches: string[] = [];
    for (const file of readdirSync(MCP_DIR).filter((f) => f.endsWith(".ts")).sort()) {
      const src = readFileSync(join(MCP_DIR, file), "utf8");
      for (const m of src.matchAll(WRITE)) matches.push(`${file}: ${m[1]} ${m[2]}`);
    }
    // KNOWN: `tokens.ts` writes `mcp_tokens`. None of these is reachable from
    // a tool call: mint (user + agent), revoke, renew, rotate and migrate back
    // the session-authenticated /api/mcp/tokens routes (src/http/routes/mcp.ts),
    // and the last two UPDATEs are the per-request last_used_at / use_count
    // bookkeeping on the token that authenticated the request. Scope rows are
    // written by permissions/token-scope.ts and audit rows by audit/mcp-audit.ts,
    // both outside src/mcp. Pinned exactly, so any NEW write fails this test.
    expect(matches).toEqual([
      "tokens.ts: INSERT INTO mcp_tokens", // createMcpToken (user)
      "tokens.ts: INSERT INTO mcp_tokens", // insertAgentRow (mint/rotate/migrate)
      "tokens.ts: DELETE FROM mcp_tokens", // revokeMcpToken
      "tokens.ts: UPDATE mcp_tokens", // renewMcpToken
      "tokens.ts: DELETE FROM mcp_tokens", // rotate: old row
      "tokens.ts: DELETE FROM mcp_tokens", // migrate: old user row
      "tokens.ts: UPDATE mcp_tokens", // last_used_at / last_client
      "tokens.ts: UPDATE mcp_tokens", // use_count
    ]);
  });

  it("the tool dispatch path never imports the token mint/revoke functions", () => {
    for (const file of DISPATCH_FILES) {
      const src = readFileSync(join(MCP_DIR, file), "utf8");
      expect(src, file).not.toMatch(
        /\b(createMcpToken|createAgentToken|rotateMcpToken|renewMcpToken|migrateUserToken|revokeMcpToken)\b/,
      );
    }
  });

  it("the tool dispatch path has no SQL naming the audit log, grants, tokens, scopes or registry", () => {
    // ADR 0003 item 4: no tool can read, forge or skip audit rows, or reach the
    // tables that decide who may do what. Any statement (read OR write) counts,
    // in any case, quoted or not.
    const SQL =
      /\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+"?(mcp_audit|shares|mcp_tokens|mcp_token_scopes|participants|member)\b/gi;
    const matches: string[] = [];
    for (const file of DISPATCH_FILES) {
      const src = readFileSync(join(MCP_DIR, file), "utf8");
      for (const m of src.matchAll(SQL)) matches.push(`${file}: ${m[0]}`);
    }
    expect(matches).toEqual([]);
  });

  it("src/mcp only ever TYPE-imports the audit module (the sink is injected)", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(MCP_DIR).filter((f) => f.endsWith(".ts")).sort()) {
      const src = readFileSync(join(MCP_DIR, file), "utf8");
      for (const m of src.matchAll(/\b(import|export)\s+((?:(?!\bfrom\b)[^;])*?)\s*from\s*["']\.\.\/audit\//g)) {
        if (!/^type\s/.test(m[2])) offenders.push(`${file}: ${m[0]}`);
      }
      for (const m of src.matchAll(/\b(import|require)\s*\(\s*["']\.\.\/audit\//g)) {
        offenders.push(`${file}: ${m[0]}`);
      }
      // A bare side-effect import (`import "../audit/x.js"`).
      for (const m of src.matchAll(/\bimport\s*["']\.\.\/audit\//g)) offenders.push(`${file}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });
});
