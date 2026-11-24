// Web build smoke: serve `dist-web/` with `vite preview`, load it in headless
// Chromium, and fail on any uncaught page error or console error. Saves a
// screenshot of whatever first screen the app booted to.
//
//   pnpm --filter desktop build:web && pnpm --filter desktop smoke:web
//
// Env: WEB_SMOKE_PORT (default 4180), WEB_SMOKE_SCREENSHOT (output path),
// WEB_SMOKE_SETTLE_MS (how long to watch after load, default 3000).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.WEB_SMOKE_PORT || 4180);
const screenshot = process.env.WEB_SMOKE_SCREENSHOT || "/mnt/project-files/noam/mockups/w1-web-boot.png";
const settleMs = Number(process.env.WEB_SMOKE_SETTLE_MS || 3000);
const url = `http://127.0.0.1:${port}/`;

if (!existsSync(`${root}/dist-web/index.html`)) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

const preview = spawn(
  "pnpm",
  ["exec", "vite", "preview", "--mode", "web", "--outDir", "dist-web", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
);
let previewLog = "";
preview.stdout.on("data", (d) => (previewLog += d));
preview.stderr.on("data", (d) => (previewLog += d));

function waitForServer(attempts = 100) {
  return new Promise((resolve, reject) => {
    const poll = (remaining) => {
      const call = request(url, { method: "HEAD" }, (response) => {
        response.resume();
        if ((response.statusCode ?? 500) < 500) resolve();
        else retry(remaining);
      });
      call.on("error", () => retry(remaining));
      call.end();
    };
    const retry = (remaining) => {
      if (remaining <= 0) reject(new Error(`vite preview did not start:\n${previewLog}`));
      else setTimeout(() => poll(remaining - 1), 100);
    };
    poll(attempts);
  });
}

const problems = [];
const warnings = [];
let browser;
let exitCode = 0;
try {
  await waitForServer();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
    else if (msg.type() === "warning") warnings.push(msg.text());
  });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(settleMs);

  const state = await page.evaluate(() => ({
    title: document.title,
    rootChildren: document.getElementById("root")?.childElementCount ?? 0,
    text: (document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 300),
  }));
  mkdirSync(dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });

  console.log(`title: ${state.title}`);
  console.log(`#root children: ${state.rootChildren}`);
  console.log(`visible text: ${state.text}`);
  console.log(`screenshot: ${screenshot}`);
  console.log(`console warnings (not failures): ${warnings.length}`);
  for (const w of warnings) console.log(`  warn: ${w.split("\n")[0]}`);
  if (state.rootChildren === 0) problems.push("React rendered nothing into #root");
  if (problems.length) {
    console.error(`FAIL: ${problems.length} problem(s)`);
    for (const p of problems) console.error(`  ${p}`);
    exitCode = 1;
  } else {
    console.log("PASS: no uncaught page errors, no console errors");
  }
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await browser?.close();
  preview.kill();
}
process.exit(exitCode);
