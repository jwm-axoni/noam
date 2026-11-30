#!/usr/bin/env node
// Call the instance's MCP endpoint (POST /api/mcp, JSON-RPC 2.0) the way an agent does.
// The first call signs in as the demo owner and mints an agent token for the seeded
// "Docs steward" agent (preset editor), kept in the state folder for later calls.
//
//   node .claude/skills/verify-noam/scripts/mcp.mjs tools/list
//   node .claude/skills/verify-noam/scripts/mcp.mjs read_note '{"docId":"<id>"}'
//   node .claude/skills/verify-noam/scripts/mcp.mjs edit_note '{"docId":"<id>","expectedRevision":"<sha>","ops":[...]}'
//   VERIFY_NOAM_MCP_PRESET=reader node .claude/skills/verify-noam/scripts/mcp.mjs tools/list   # a second, read-only token
//   VERIFY_NOAM_MCP_LABEL=run2 node .claude/skills/verify-noam/scripts/mcp.mjs ...             # a fresh token (no taint)
//
// A method other than tools/list, initialize or ping is sent as tools/call with that tool
// name. Prints the JSON-RPC response; exit 1 on an error response or a tool error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = process.env.VERIFY_NOAM_PORT || "4510";
const state = process.env.VERIFY_NOAM_STATE || join(process.env.TMPDIR || tmpdir(), `verify-noam-${port}`);
if (!existsSync(join(state, "instance.env"))) {
  console.error(`mcp: no instance in ${state}; run launch.sh first`);
  process.exit(1);
}
const instance = Object.fromEntries(
  readFileSync(join(state, "instance.env"), "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const origin = instance.origin;
const preset = process.env.VERIFY_NOAM_MCP_PRESET || "editor";
// One token per (preset, label). A token that read a managed space (HR, Legal in the demo)
// is "tainted" for 30 minutes and its writes outside that space are refused
// (egress_blocked: managed_taint), so a journey that writes takes a fresh label.
const label = (process.env.VERIFY_NOAM_MCP_LABEL || "default").replace(/[^\w-]/g, "");
const tokenFile = join(state, `mcp-token-${preset}-${label}`);

async function mint() {
  const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "demo-owner@example.invalid", password: "demopass1234" }),
  });
  if (!signIn.ok) throw new Error(`sign-in failed: HTTP ${signIn.status}`);
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const orgs = await (await fetch(`${origin}/api/auth/organization/list`, { headers: { cookie } })).json();
  const orgId = (Array.isArray(orgs) ? orgs : []).find((o) => o.slug === "demo-vault")?.id;
  if (!orgId) throw new Error("the demo owner is not in the demo-vault workspace (was the demo seed run?)");
  const people = await (await fetch(`${origin}/api/orgs/${orgId}/participants`, { headers: { cookie } })).json();
  const agent = (people.participants ?? people).find((p) => p.kind === "agent" && /Docs steward/.test(p.displayName ?? p.name ?? ""));
  if (!agent) throw new Error("the seeded Docs steward agent is missing (was the demo seed run?)");
  const res = await fetch(`${origin}/api/mcp/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie },
    body: JSON.stringify({ kind: "agent", participantId: agent.id, preset, name: `verify-noam ${preset} ${label}` }),
  });
  const body = await res.json();
  if (!body.token) throw new Error(`token mint refused: HTTP ${res.status} ${JSON.stringify(body)}`);
  writeFileSync(tokenFile, body.token, { mode: 0o600 });
  return body.token;
}

const token = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : await mint();
const [method = "tools/list", rawArgs = "{}"] = process.argv.slice(2);
const plain = ["tools/list", "initialize", "ping"].includes(method);
const request = {
  jsonrpc: "2.0",
  id: Date.now(),
  method: plain ? method : "tools/call",
  params: plain ? JSON.parse(rawArgs) : { name: method, arguments: JSON.parse(rawArgs) },
};
const res = await fetch(`${origin}/api/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
  body: JSON.stringify(request),
});
const text = await res.text();
console.log(text);
let parsed = null;
try {
  parsed = JSON.parse(text);
} catch {
  /* not JSON */
}
process.exit(!res.ok || !parsed || parsed.error || parsed.result?.isError ? 1 : 0);
