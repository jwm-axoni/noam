#!/usr/bin/env node
// Journey: an agent's MCP edit lands live on a page a person has open, and a read-only
// agent is refused. This is the product's core promise (AI edits merge into what people
// are looking at), and the proof run for this skill.
//
//   node .claude/skills/verify-noam/scripts/journey-agent-edit.mjs [--note "<path in vault>"]
//
// 1. The demo owner opens the note in Chromium (1280 px) and the editor shows its text.
// 2. A `reader` agent token's append_note is refused, and the page and the stored updates
//    are unchanged.
// 3. The `editor` agent (Docs steward) appends a unique line with append_note.
// 4. Without a reload, the line appears in the open editor; the server stored new Yjs
//    updates for that doc; read_note returns the line.
// Screenshots before and after go to the evidence folder. The last line is JSON.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../../../..");
const { chromium } = createRequire(join(repo, "app/apps/desktop/package.json"))("playwright");
const pg = createRequire(join(repo, "app/apps/server/package.json"))("pg");

const args = process.argv.slice(2);
const notePath = args.includes("--note") ? args[args.indexOf("--note") + 1] : "Engineering/Projects/Mobile app beta.md";
const port = process.env.VERIFY_NOAM_PORT || "4510";
const state = process.env.VERIFY_NOAM_STATE || join(process.env.TMPDIR || tmpdir(), `verify-noam-${port}`);
const evidence = process.env.VERIFY_NOAM_EVIDENCE || join(process.env.TMPDIR || tmpdir(), "verify-noam-evidence");
if (!existsSync(join(state, "instance.env"))) {
  console.error(`journey: no instance in ${state}; run launch.sh first`);
  process.exit(1);
}
const instance = Object.fromEntries(
  readFileSync(join(state, "instance.env"), "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
mkdirSync(evidence, { recursive: true });

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const mcp = (method, params, preset = "editor") => {
  try {
    const out = execFileSync("node", [join(here, "mcp.mjs"), method, JSON.stringify(params)], {
      // Fresh tokens for this run: an older token may be tainted by a managed-space read.
      env: { ...process.env, VERIFY_NOAM_MCP_PRESET: preset, VERIFY_NOAM_MCP_LABEL: runLabel },
      encoding: "utf8",
    });
    return { ok: true, body: JSON.parse(out) };
  } catch (err) {
    return { ok: false, body: (() => { try { return JSON.parse(err.stdout); } catch { return err.stdout; } })() };
  }
};
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const db = new pg.Pool({ connectionString: instance.database_url });
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const note = await one(
  `SELECT n.id FROM notes n JOIN vaults v ON v.id = n.vault_id JOIN organization o ON o.id = v.organization_id
    WHERE o.slug = 'demo-vault' AND n.rel_path = $1 AND n.deleted_at IS NULL`,
  [notePath],
);
if (!note) {
  console.error(`journey: no note at ${notePath}`);
  process.exit(1);
}
const docId = note.id;
const updates = async () => Number((await one(`SELECT count(*) AS n FROM doc_updates WHERE doc_id = $1`, [docId])).n);
const runLabel = randomUUID().slice(0, 8);
const marker = `Agent check ${runLabel}`;
const files = [];
const problems = [];

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => msg.type() === "error" && problems.push(`console.error: ${msg.text()}`));
  await page.goto(`${instance.origin}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill("demo-owner@example.invalid");
  await page.getByLabel("Password").fill("demopass1234");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\//, { timeout: 20000 });
  await page.goto(`${instance.origin}/v/demo-vault/n/${docId}`, { waitUntil: "load" });
  const editor = page.locator(".web-note .cm-content").first();
  await editor.waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  const before = await editor.innerText();
  check("the owner's open page shows the note's text", before.trim().length > 0, `${before.trim().length} chars`);
  const shotBefore = join(evidence, "agent-edit-1-before.png");
  await page.screenshot({ path: shotBefore });
  files.push({ file: shotBefore, sha256: sha(shotBefore) });

  const storedBefore = await updates();
  // The reader must really be signed in (it can read the note), and its write must come back
  // as the permission refusal, so a failed mint or a server error cannot pass for a refusal.
  const readerRead = mcp("read_note", { docId }, "reader");
  check("the reader agent's token works (read_note succeeds)", readerRead.ok, JSON.stringify(readerRead.body).slice(0, 160));
  const refused = mcp("append_note", { docId, text: `\n\nSHOULD-NOT-APPEAR ${marker}` }, "reader");
  const refusal = refused.body?.result?.isError === true ? JSON.stringify(refused.body.result.content ?? "") : "";
  check(
    "a reader agent's append_note is refused as read-only",
    !refused.ok && /read-only for you/.test(refusal),
    JSON.stringify(refused.body).slice(0, 160),
  );
  await page.waitForTimeout(1500);
  check("…and the open page did not change", !(await editor.innerText()).includes("SHOULD-NOT-APPEAR"));
  check("…and the server stored no update", (await updates()) === storedBefore, `${storedBefore} stored updates`);

  const appended = mcp("append_note", { docId, text: `\n\n${marker}\n`, idempotencyKey: marker });
  check("the editor agent's append_note succeeds", appended.ok, JSON.stringify(appended.body).slice(0, 160));
  let live = false;
  try {
    await page.locator(".web-note .cm-content", { hasText: marker }).first().waitFor({ timeout: 15000 });
    live = true;
  } catch {
    /* reported below */
  }
  check("the line appears in the open editor without a reload", live);
  const storedAfter = await updates();
  check("the server stored new Yjs updates for the doc", storedAfter > storedBefore, `${storedBefore} -> ${storedAfter}`);
  const reread = mcp("read_note", { docId });
  check("read_note returns the line", JSON.stringify(reread.body).includes(marker));
  if (live) await page.locator(".web-note .cm-content", { hasText: marker }).first().evaluate((el) => el.lastElementChild?.scrollIntoView());
  const shotAfter = join(evidence, "agent-edit-2-after.png");
  await page.screenshot({ path: shotAfter });
  files.push({ file: shotAfter, sha256: sha(shotAfter) });
  await context.close();
} finally {
  await browser.close();
  await db.end();
}
for (const p of problems) check("no page or console errors", false, p);
const failed = results.filter((r) => !r.ok).length;
console.log(JSON.stringify({ result: failed ? "fail" : "pass", docId, notePath, marker, files, results }));
process.exit(failed ? 1 : 0);
