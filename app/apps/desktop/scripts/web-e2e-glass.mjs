// Browser run for the Glass setting (picked option 2: a slider from Solid to
// Clear under Your settings › Appearance; mockups and the parity list in
// docs/design/serenity-refresh/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-glass.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - a new device opens at Medium, the default: nothing written on <html>,
//      the top bar frosted at 24px and the palette's own opacity;
//    - the arrow keys, Home and End move the slider and name the level to a
//      screen reader; Solid drops the backdrop filter and is opaque, Clear is
//      40px at 56%; the choice survives a reload (the pre-paint script) and
//      Reset to default forgets it;
//    - the preview follows the slider; another colour theme turns the row off
//      with a plain line; Reduce transparency (emulated) turns it off with a
//      note and makes the chrome solid;
//    - a note page at full width with its ⋯ menu open over the cover and the
//      text, at Solid, Medium and Clear, light and dark; at 390 px the slider
//      stacks above the preview.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-glass).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4399).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_glass";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-glass");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
}
run(["src/db/migrate.ts"]);
if (process.env.WEB_E2E_SKIP_SEED !== "1") run(["scripts/demo/seed-demo-org.ts", "--reset"]);

const db = new pg.Pool({ connectionString: DATABASE_URL });
const server = spawn("pnpm", ["exec", "tsx", "src/index.ts"], {
  cwd: serverDir,
  env: {
    ...process.env,
    DATABASE_URL,
    PORT: String(PORT),
    HOCUSPOCUS_PORT: String(PORT + 1),
    BETTER_AUTH_URL: ORIGIN,
    WEB_APP_DIR,
    FRESHNESS_SWEEP_MINUTES: "0",
    FACTORY_TRIGGER_POLL_SECONDS: "0",
    SOURCES_POLL_SECONDS: "0",
    NODE_ENV: "development",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

async function waitForHealth(ms = 30000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      if ((await fetch(`${ORIGIN}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${serverLog}`);
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** What the chrome draws: the top bar's glass layer (blur and opacity), the
 *  properties written on <html>, and the stored level. */
const chrome = (page) =>
  page.evaluate(() => {
    const alpha = (c) => {
      const slash = /\/\s*([\d.]+)\s*\)$/.exec(c);
      if (slash) return Number(slash[1]);
      const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(c);
      return rgba ? Number(rgba[1]) : 1;
    };
    const bar = document.querySelector(".web-topbar");
    const before = getComputedStyle(bar, "::before");
    const root = document.documentElement.style;
    let stored = null;
    try {
      stored = localStorage.getItem("noam.glass");
    } catch {
      /* denied */
    }
    return {
      layer: before.content,
      filter: before.backdropFilter,
      alpha: alpha(before.backgroundColor),
      written: root.getPropertyValue("--glass-filter"),
      stored,
    };
  });

/** The slider as a person and a screen reader meet it. */
const slider = (page) =>
  page.evaluate(() => {
    const input = document.querySelector(".web-me-glass-range");
    const side = document.querySelector(".web-me-glass-side");
    return {
      value: Number(input.value),
      disabled: input.disabled,
      valueText: input.getAttribute("aria-valuetext"),
      readout: document.querySelector(".web-me-glass-read b")?.textContent,
      caption: document.querySelector(".web-me-glass-preview figcaption")?.textContent,
      reset: document.querySelector(".web-me-glass-reset").disabled ? "off" : "on",
      preview: getComputedStyle(side).backdropFilter,
      note: document.querySelector(".web-me-glass-note")?.textContent ?? null,
      why: document.querySelector("#me-glass-why")?.textContent ?? null,
    };
  });

/** Scroll the nearest scrolling box around `selector` by `top` px. */
const scrollAround = (page, selector, top) =>
  page.evaluate(
    ([sel, y]) => {
      for (let el = document.querySelector(sel); el; el = el.parentElement) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) {
          el.scrollTop = y;
          return true;
        }
      }
      return false;
    },
    [selector, top],
  );

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const expense = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, "HR/Policies/Expense reimbursement.md"])).id;
  const settingsUrl = `${ORIGIN}/v/demo-vault/settings/me`;

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const range = page.getByRole("slider", { name: "Glass" });
  const openSettings = async () => {
    await page.goto(settingsUrl, { waitUntil: "load" });
    await range.waitFor({ timeout: 20000 });
    // The Appearance card's top runs under the frosted top bar.
    await scrollAround(page, ".web-me-glass-range", 560);
    await page.waitForTimeout(300);
  };
  const shoot = (name) => page.screenshot({ path: join(SHOTS, `${name}.png`) });

  // ── Medium, the default ───────────────────────────────────────────────────
  await openSettings();
  let c = await chrome(page);
  let s = await slider(page);
  check("a new device opens at Medium, the default", s.value === 65 && s.valueText === "Medium, the default" && s.readout === "Medium", JSON.stringify(s));
  check("…with Reset off and the caption naming the default", s.reset === "off" && s.caption === "Preview · Medium (default)", JSON.stringify(s));
  check("…nothing written on <html> or stored", c.written === "" && c.stored === null, JSON.stringify(c));
  check("…and the top bar frosted as the palette ships it (24px, 72%)", /blur\(24px\)/.test(c.filter) && Math.abs(c.alpha - 0.72) < 0.005, JSON.stringify(c));
  await shoot("glass-medium-settings-1280-light");
  await page.locator('section[aria-labelledby="me-appearance"]').screenshot({ path: join(SHOTS, "glass-appearance-card-1280-light.png") });

  // ── The keyboard ──────────────────────────────────────────────────────────
  await range.focus();
  await page.keyboard.press("ArrowRight");
  s = await slider(page);
  check("ArrowRight moves one step and says where", s.value === 66 && s.valueText === "Medium, 66 of 100" && s.reset === "on", JSON.stringify(s));
  await page.keyboard.press("Home");
  s = await slider(page);
  c = await chrome(page);
  check("Home is Solid", s.value === 0 && s.valueText === "Solid" && s.readout === "Solid", JSON.stringify(s));
  check("…no backdrop filter and fully opaque", c.filter === "none" && c.alpha === 1 && c.written === "none" && c.stored === "0", JSON.stringify(c));
  check("…and the preview is solid too", s.preview === "none", s.preview);
  await shoot("glass-solid-settings-1280-light");
  await page.keyboard.press("End");
  s = await slider(page);
  c = await chrome(page);
  check("End is Clear", s.value === 100 && s.valueText === "Clear" && s.caption === "Preview · Clear", JSON.stringify(s));
  check("…40px at its 56% floor", /blur\(40px\)/.test(c.filter) && Math.abs(c.alpha - 0.56) < 0.005 && c.stored === "100", JSON.stringify(c));
  check("…and the preview follows", /blur\(40px\)/.test(s.preview), s.preview);
  await shoot("glass-clear-settings-1280-light");

  // ── Pre-paint: the choice is on <html> before the app runs ────────────────
  await page.goto(settingsUrl, { waitUntil: "commit" });
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-theme-preset"));
  const early = await page.evaluate(() => ({
    mounted: (document.getElementById("root")?.childElementCount ?? 0) > 0,
    written: document.documentElement.style.getPropertyValue("--glass-filter"),
  }));
  check("after a reload the pre-paint script has written Clear on <html>", early.written === "blur(40px) saturate(210%)", JSON.stringify(early));
  await range.waitFor({ timeout: 20000 });
  check("…and the slider reads it back", (await slider(page)).value === 100);

  // ── Dragging and the preview ──────────────────────────────────────────────
  await range.fill("30");
  s = await slider(page);
  check("dragging to Subtle names it and frosts the preview at 8px", s.valueText === "Subtle" && /blur\(8px\)/.test(s.preview), JSON.stringify(s));

  // ── Reset to default ──────────────────────────────────────────────────────
  await page.getByRole("button", { name: "Reset to default" }).click();
  s = await slider(page);
  c = await chrome(page);
  check("Reset to default forgets the choice", s.value === 65 && s.reset === "off" && c.stored === null && c.written === "", JSON.stringify({ s, c }));
  check("…and the top bar is the palette's Medium again", /blur\(24px\)/.test(c.filter) && Math.abs(c.alpha - 0.72) < 0.005, JSON.stringify(c));

  // ── Dark: the palette's own Medium (76%), then Solid and Clear ─────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings();
  c = await chrome(page);
  check("dark Medium keeps the palette's 76%", /blur\(24px\)/.test(c.filter) && Math.abs(c.alpha - 0.76) < 0.005, JSON.stringify(c));
  await shoot("glass-medium-settings-1280-dark");
  await range.fill("0");
  await shoot("glass-solid-settings-1280-dark");
  await range.fill("100");
  c = await chrome(page);
  // Dark stops at its floor (--glass-alpha-floor): at 52% a menu label over a
  // bright cover measured 3.4:1.
  check("dark Clear is 40px and no clearer than its 70% floor", /blur\(40px\)/.test(c.filter) && Math.abs(c.alpha - 0.7) < 0.005, JSON.stringify(c));
  await shoot("glass-clear-settings-1280-dark");

  // ── Between the phone layout and a wide window: the labels keep apart ─────
  await page.emulateMedia({ colorScheme: "light" });
  for (const width of [701, 768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await openSettings();
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll(".web-me-glass-ends span")].map((el) => {
        const r = el.getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.right)];
      }),
    );
    const apart = labels.length === 4 && labels.every((l, i) => i === 0 || l[0] >= labels[i - 1][1]);
    check(`${width} px: the four slider labels do not overlap`, apart, JSON.stringify(labels));
    await shoot(`glass-settings-${width}-light`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // ── A note page behind the chrome: the ⋯ menu over the text ───────────────
  const noteAt = async (level, mode) => {
    await page.emulateMedia({ colorScheme: mode });
    await page.evaluate((v) => {
      if (v === null) localStorage.removeItem("noam.glass");
      else localStorage.setItem("noam.glass", v);
      // Full width runs the text and the table under the menu.
      localStorage.setItem("noam.web.pageWidth", "full");
    }, level);
    await page.goto(`${ORIGIN}/v/demo-vault/n/${expense}`, { waitUntil: "load" });
    await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "More" }).click();
    await page.locator(".web-menu").first().waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    const menu = await page.evaluate(() => getComputedStyle(document.querySelector(".web-menu")).backdropFilter);
    // A cover scrolls behind the top bar, so its words are the primary colour.
    const crumbs = await page.evaluate(() => {
      const li = [...document.querySelectorAll(".web-topbar .web-crumb li, .web-topbar .icon-btn:not(.is-on)")].map((el) => getComputedStyle(el).color);
      return { li, primary: getComputedStyle(document.querySelector(".web-topbar .web-crumb li[aria-current='page']")).color };
    });
    check(`${mode} ${level ?? "default"}: every breadcrumb word and top bar icon is the primary text colour`, crumbs.li.length > 1 && crumbs.li.every((c) => c === crumbs.primary), JSON.stringify(crumbs));
    await page.screenshot({ path: join(SHOTS, `glass-${level === null ? "medium" : level === "0" ? "solid" : "clear"}-note-1280-${mode}.png`) });
    await page.keyboard.press("Escape");
    return menu;
  };
  for (const mode of ["light", "dark"]) {
    check(`${mode}: the ⋯ menu has no filter at Solid`, (await noteAt("0", mode)) === "none");
    check(`${mode}: …24px at Medium`, /blur\(24px\)/.test(await noteAt(null, mode)));
    check(`${mode}: …40px at Clear`, /blur\(40px\)/.test(await noteAt("100", mode)));
  }

  // Share holds small grey text, so it stays nearly solid even at Clear: at 90%
  // its count and foot note measured under 4.5:1 over a black or white cover.
  for (const mode of ["light", "dark"]) {
    await noteAt("100", mode);
    await page.locator(".web-share-btn").click();
    await page.locator(".web-share").waitFor({ timeout: 5000 });
    const share = await page.evaluate(() => {
      const slash = /\/\s*([\d.]+)\s*\)$/.exec(getComputedStyle(document.querySelector(".web-share")).backgroundColor);
      return slash ? Number(slash[1]) : 1;
    });
    check(`${mode} Clear: the Share window is at least 97% solid`, share >= 0.97, String(share));
    await page.keyboard.press("Escape");
  }

  await page.evaluate(() => localStorage.removeItem("noam.web.pageWidth"));

  // ── Another colour theme: off, with a plain line ───────────────────────────
  await page.emulateMedia({ colorScheme: "light" });
  await openSettings();
  await page.getByRole("radio", { name: "Graphite" }).click();
  s = await slider(page);
  check("under Graphite the slider is off at Solid", s.disabled && s.value === 0 && s.reset === "off", JSON.stringify(s));
  check("…saying why", s.why === "Glass comes with the Serenity colour theme. Choose Serenity above to use it.", s.why);
  await page.locator(".web-me-glass-row").scrollIntoViewIfNeeded();
  await shoot("glass-other-theme-settings-1280-light");
  await page.getByRole("radio", { name: "Serenity" }).click();
  s = await slider(page);
  check("…and Serenity brings the choice back", !s.disabled && s.value === 100, JSON.stringify(s));

  // ── Reduce transparency (emulated) ────────────────────────────────────────
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  await scrollAround(page, ".web-me-glass-range", 560);
  await page.waitForTimeout(300);
  s = await slider(page);
  c = await chrome(page);
  check("with Reduce transparency the slider is off at Solid", s.disabled && s.value === 0 && s.valueText === "Solid, Reduce transparency is on", JSON.stringify(s));
  check("…a note says the choice comes back", /Your choice comes back when you turn it off/.test(s.note ?? ""), s.note ?? "");
  check("…and the top bar's glass layer is gone", c.layer === "none", JSON.stringify(c));
  await shoot("glass-reduced-transparency-settings-1280-light");
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });

  // ── 390 px: slider, then preview ──────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  for (const [mode, level] of ["light", "dark"].flatMap((m) => [[m, "0"], [m, null], [m, "100"]])) {
    const name = level === null ? "medium" : level === "0" ? "solid" : "clear";
    await phone.evaluate((v) => (v === null ? localStorage.removeItem("noam.glass") : localStorage.setItem("noam.glass", v)), level);
    await phone.emulateMedia({ colorScheme: mode });
    await phone.goto(settingsUrl, { waitUntil: "load" });
    await phone.getByRole("slider", { name: "Glass" }).waitFor({ timeout: 20000 });
    await phone.locator(".web-me-glass-head").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await phone.evaluate(() => {
      for (let el = document.querySelector(".web-me-glass-head"); el; el = el.parentElement) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) return void (el.scrollTop -= 60);
      }
    });
    await phone.waitForTimeout(300);
    const stack = await phone.evaluate(() => ({
      slider: document.querySelector(".web-me-glass-slider").getBoundingClientRect().bottom,
      preview: document.querySelector(".web-me-glass-preview").getBoundingClientRect().top,
    }));
    check(`390 ${mode} ${name}: the preview sits under the slider`, stack.preview >= stack.slider, JSON.stringify(stack));
    check(`390 ${mode} ${name}: …and nothing scrolls sideways`, await noOverflow(phone));
    await phone.screenshot({ path: join(SHOTS, `glass-${name}-settings-390-${mode}.png`) });
  }

  // ── The calm sidebar: Inter, no lines between groups, grey icons by choice ──
  const side = () =>
    page.evaluate(() => {
      const row = document.querySelector(".web-sec-body .web-side-nav-row");
      const icon = row.querySelector(".web-sec-icon");
      const head = document.querySelector(".web-sidebar .web-sec-head");
      const caret = head.querySelector(".web-sec-caret").getBoundingClientRect();
      const box = head.getBoundingClientRect();
      return {
        font: getComputedStyle(row).fontFamily,
        loaded: document.fonts.check('12.5px "Inter Variable"'),
        lines: [...document.querySelectorAll(".web-sidebar .web-sec")].map((el) => getComputedStyle(el).borderTopColor),
        icon: getComputedStyle(icon).color,
        row: getComputedStyle(row).color,
        headLeft: Math.round(head.querySelector(".web-sec-caret").nextSibling ? box.left + parseFloat(getComputedStyle(head).paddingLeft) : 0),
        iconLeft: Math.round(icon.getBoundingClientRect().left),
        caretInside: caret.left >= box.left + 4 && caret.right <= box.right - 4,
      };
    });
  const clear = (c) => /,\s*0\)$|\/\s*0\)$|^transparent$/.test(c);
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await page.evaluate(() => {
      localStorage.removeItem("noam.glass");
      localStorage.removeItem("noam.web.sidebarIcons");
    });
    await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
    await page.locator(".web-sec-body .web-side-nav-row").first().waitFor({ timeout: 20000 });
    // The groups arrive one read at a time: wait for Filters before counting lines.
    await page.locator(".web-sidebar .web-sec-filters").waitFor({ timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    let sb = await side();
    check(`${mode}: the sidebar is set in Inter, bundled with the app`, /^"?Inter Variable/.test(sb.font) && sb.loaded, JSON.stringify(sb));
    check(`${mode}: no line is drawn above a sidebar group`, sb.lines.length > 1 && sb.lines.every(clear), JSON.stringify(sb.lines));
    check(`${mode}: a type's icon is its row's own grey by default`, sb.icon === sb.row, JSON.stringify(sb));
    check(`${mode}: a group heading starts where the row icons do, its arrow inside the button`, sb.headLeft === sb.iconLeft && sb.caretInside, JSON.stringify(sb));
    await shoot(`sidebar-plain-1280-${mode}`);
    await page.goto(settingsUrl, { waitUntil: "load" });
    await page.getByRole("radio", { name: /^Plain/ }).focus();
    await page.keyboard.press("ArrowRight");
    const picked = await page.evaluate(() => [document.activeElement?.textContent ?? "", localStorage.getItem("noam.web.sidebarIcons")]);
    check(`${mode}: Right Arrow moves the Sidebar icons choice to Colour`, /^Colour/.test(picked[0]) && picked[1] === "color", JSON.stringify(picked));
    await scrollAround(page, "#me-icons", 900);
    await page.waitForTimeout(300);
    await shoot(`sidebar-icons-setting-1280-${mode}`);
    await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
    await page.locator(".web-sec-body .web-side-nav-row").first().waitFor({ timeout: 20000 });
    await page.waitForTimeout(600);
    sb = await side();
    check(`${mode}: choosing Colour in Your settings gives the icon its type's colour`, sb.icon !== sb.row, JSON.stringify(sb));
    await shoot(`sidebar-color-1280-${mode}`);
  }
  await page.evaluate(() => localStorage.removeItem("noam.web.sidebarIcons"));
  await page.emulateMedia({ colorScheme: "light" });

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
