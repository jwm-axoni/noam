// Side-by-side parity images for docs/design/ask-citations/: a frame of the
// picked mockup (option B) beside the whole built screen, for the parity list.
//
//   node scripts/web-e2e-ask-citations.mjs        # writes the built-*.png screens
//   node scripts/ask-citations-side-by-side.mjs   # writes side-by-side-*.png
//
// The crops are the mockup frames' boxes in option-b.png / destination.png
// (measured in their displayed size, scaled to pixels).

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const dir = process.argv[2] || join(desktopDir, "..", "..", "..", "docs", "design", "ask-citations");
const { chromium } = createRequire(join(desktopDir, "package.json"))("playwright");
const png = (f) => `data:image/png;base64,${readFileSync(join(dir, f)).toString("base64")}`;
const B = 2560 / 1531; // option-b.png: display → pixels
const D = 1.28; // destination.png
const box = (k, x1, y1, x2, y2) => [x1 * k, y1 * k, (x2 - x1) * k, (y2 - y1) * k].map(Math.round);
const jobs = [
  ["side-by-side-rail.png", "option-b.png", box(B, 83, 180, 489, 785), "built-rail-1280.png", "Rail panel"],
  ["side-by-side-card.png", "option-b.png", box(B, 530, 180, 948, 775), "built-card-1280.png", "Floating page card"],
  ["side-by-side-phone.png", "option-b.png", box(B, 983, 180, 1448, 1145), "built-card-390.png", "Phone, the card's sheet"],
  ["side-by-side-home.png", "option-b.png", box(B, 83, 1183, 1003, 1780), "built-home-1280.png", "Home's source cards"],
  ["side-by-side-dark.png", "option-b.png", box(B, 1037, 1183, 1444, 1620), "built-rail-popover-dark-1280.png", "Dark, rail popover"],
  ["side-by-side-destination.png", "destination.png", box(D, 108, 232, 1232, 1035), "built-destination-1280.png", "After a click"],
];
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [out, mock, [sx, sy, sw, sh], built, title] of jobs) {
  const data = await page.evaluate(
    async ({ mockUrl, builtUrl, sx, sy, sw, sh, title }) => {
      const load = (u) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
      const [m, b] = await Promise.all([load(mockUrl), load(builtUrl)]);
      const H = 1200, pad = 40, head = 70;
      const mw = Math.round((sw * H) / sh), bw = Math.round((b.width * H) / b.height);
      const c = document.createElement("canvas");
      c.width = Math.max(pad * 3 + mw + bw, 1100); c.height = head + H + pad;
      const g = c.getContext("2d");
      g.fillStyle = "#f4f3f0"; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#2b2a28"; g.font = "600 30px -apple-system, Helvetica, Arial, sans-serif";
      g.fillText(`${title}: picked mockup (option B), left · built, right`, pad, 46);
      g.drawImage(m, sx, sy, sw, sh, pad, head, mw, H);
      g.drawImage(b, 0, 0, b.width, b.height, pad * 2 + mw, head, bw, H);
      g.strokeStyle = "#d8d5ce"; g.lineWidth = 2;
      g.strokeRect(pad, head, mw, H); g.strokeRect(pad * 2 + mw, head, bw, H);
      return c.toDataURL("image/png");
    },
    { mockUrl: png(mock), builtUrl: png(built), sx, sy, sw, sh, title },
  );
  writeFileSync(join(dir, out), Buffer.from(data.split(",")[1], "base64"));
  console.log("wrote", out);
}
await browser.close();
