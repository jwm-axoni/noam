#!/usr/bin/env node
// Drive the instance launch.sh started, as a real user in headless Chromium, and capture
// evidence. One screen, four ways (1280 and 390 px, light and dark), with the shared layout
// check before every screenshot, and a failure on any page error or console error.
//
//   node .claude/skills/verify-noam/scripts/drive.mjs --note "HR/Policies/Remote work.md"
//   node .claude/skills/verify-noam/scripts/drive.mjs --path /v/demo-vault/review --name inbox
//   node .claude/skills/verify-noam/scripts/drive.mjs --note "HR/Policies/Remote work.md" \
//        --as diego@testorg.demo --only 1280-light --mockup docs/design/<feature>/mockup-A.png
//
// Flags:
//   --note <rel path>   open this note (path inside the demo vault, with .md)
//   --path <url path>   or open this path (default /v/demo-vault, Home)
//   --as <email>        sign in as this demo account (default the owner); password demopass1234
//   --name <label>      file name stem for the screenshots (default from --note/--path)
//   --only <list>       comma list of 1280-light, 1280-dark, 390-light, 390-dark (default all)
//   --mockup <png>      also write <name>-sxs-<variant>.png: the mockup left, the build right
//   --wait <selector>   wait for this CSS selector before each screenshot
//   --full              full-page screenshots
//   --allow <codes>     comma list of HTTP statuses whose console errors are expected (for a
//                       member, 403 from owner-only reads such as Sources; say so in the proof)
//
// Evidence goes to $VERIFY_NOAM_EVIDENCE (default ${TMPDIR:-/tmp}/verify-noam-evidence),
// which cleanup.sh never deletes. The last line printed is a JSON summary with each file's
// sha256. Exit 1 on any page error, console error, layout problem or missing selector.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../../../..");
const desktopDir = join(repo, "app/apps/desktop");
const serverDir = join(repo, "app/apps/server");
const { chromium } = createRequire(join(desktopDir, "package.json"))("playwright");
const pg = createRequire(join(serverDir, "package.json"))("pg");
const { checkLayoutOnScreenshots } = await import(join(desktopDir, "scripts/web-e2e-layout.mjs"));

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const has = (name) => args.includes(`--${name}`);

const port = process.env.VERIFY_NOAM_PORT || "4510";
const state = process.env.VERIFY_NOAM_STATE || join(process.env.TMPDIR || tmpdir(), `verify-noam-${port}`);
const evidence = process.env.VERIFY_NOAM_EVIDENCE || join(process.env.TMPDIR || tmpdir(), "verify-noam-evidence");
if (!existsSync(join(state, "instance.env"))) {
  console.error(`drive: no instance in ${state}; run launch.sh first`);
  process.exit(1);
}
const instance = Object.fromEntries(
  readFileSync(join(state, "instance.env"), "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const origin = instance.origin;
const email = flag("as", "demo-owner@example.invalid");
const password = "demopass1234";
const notePath = flag("note");
const variants = (flag("only") || "1280-light,1280-dark,390-light,390-dark").split(",");
const mockup = flag("mockup");
const waitFor = flag("wait");
const allowed = (flag("allow") || "").split(",").filter(Boolean);
const expected = (text) => allowed.some((code) => text.includes(`status of ${code}`));
const name = flag("name") || (notePath ? basename(notePath, ".md") : (flag("path") || "home").replace(/\W+/g, "-").replace(/^-|-$/g, "")).toLowerCase().replace(/\s+/g, "-");
mkdirSync(evidence, { recursive: true });

let target = flag("path", "/v/demo-vault");
if (notePath) {
  const db = new pg.Pool({ connectionString: instance.database_url });
  const { rows } = await db.query(
    `SELECT n.id FROM notes n JOIN vaults v ON v.id = n.vault_id JOIN organization o ON o.id = v.organization_id
      WHERE o.slug = 'demo-vault' AND n.rel_path = $1 AND n.deleted_at IS NULL`,
    [notePath],
  );
  await db.end();
  if (!rows[0]) {
    console.error(`drive: no note at ${notePath} in the demo vault`);
    process.exit(1);
  }
  target = `/v/demo-vault/n/${rows[0].id}`;
}

const problems = [];
const files = [];
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const browser = await chromium.launch();
try {
  for (const variant of variants) {
    const [width, scheme] = variant.split("-");
    const phone = width === "390";
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      deviceScaleFactor: 2,
      colorScheme: scheme === "dark" ? "dark" : "light",
      hasTouch: phone,
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => problems.push(`pageerror(${variant}): ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      if (expected(msg.text())) console.error(`drive: allowed (${variant}): ${msg.text()}`);
      else problems.push(`console.error(${variant}): ${msg.text()}`);
    });
    checkLayoutOnScreenshots(page, problems, `${variant} `);

    await page.goto(`${origin}/sign-in`, { waitUntil: "load" });
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/v\//, { timeout: 20000 });
    await page.goto(`${origin}${target}`, { waitUntil: "load" });
    if (waitFor) {
      try {
        await page.waitForSelector(waitFor, { timeout: 15000 });
      } catch {
        problems.push(`missing(${variant}): ${waitFor}`);
      }
    } else {
      await page.waitForTimeout(2500);
    }
    // A screen still saying "Loading…" proves nothing: wait it out, then call it a failure.
    try {
      await page.waitForFunction(() => !/(^|\n)\s*Loading(…|\.\.\.)?\s*(\n|$)/.test(document.body.innerText), null, { timeout: 15000 });
    } catch {
      problems.push(`still loading(${variant}): the screen says Loading after 15 s`);
    }
    await page.waitForTimeout(500);
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) {
      problems.push(`sideways scroll(${variant}): the page is wider than the viewport`);
    }
    const file = join(evidence, `${name}-${variant}.png`);
    await page.screenshot({ path: file, fullPage: has("full") });
    files.push({ file, sha256: sha(file) });

    if (mockup) {
      const sxs = join(evidence, `${name}-sxs-${variant}.png`);
      const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
      const board = await browser.newPage({ viewport: { width: phone ? 860 : 2600, height: phone ? 900 : 900 } });
      await board.setContent(
        `<body style="margin:0;display:flex;gap:16px;padding:16px;background:#888;font:14px sans-serif">
           <figure style="margin:0;flex:1"><figcaption>Mockup: ${basename(mockup)}</figcaption><img style="width:100%" src="${img(mockup)}"></figure>
           <figure style="margin:0;flex:1"><figcaption>Built: ${basename(file)}</figcaption><img style="width:100%" src="${img(file)}"></figure>
         </body>`,
      );
      await board.screenshot({ path: sxs, fullPage: true });
      await board.close();
      files.push({ file: sxs, sha256: sha(sxs) });
    }
    await context.close();
  }
} finally {
  await browser.close();
}

for (const p of problems) console.error(`drive: ${p}`);
console.log(JSON.stringify({ result: problems.length ? "fail" : "pass", as: email, target, files, problems }));
process.exit(problems.length ? 1 : 0);
