// Shared layout check for the browser runs: things a screenshot shows but a
// functional check misses. Call `layoutProblems(page)` on each screen; it
// returns one line per problem among the VISIBLE controls:
//   - a select whose chevron has under 24px of room on the right,
//   - a button, select, link or label whose text is cut off (wider than its
//     box) without an ellipsis,
//   - a control that sticks out past the right edge of the viewport.

export async function layoutProblems(page, where = "") {
  const found = await page.evaluate(() => {
    const out = [];
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      // A 1 px box is text kept for screen readers only (a clipped name or count), not a control on screen.
      if (r.width <= 1 || r.height <= 1) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== "hidden" && cs.display !== "none";
    };
    const name = (el) => {
      const t = (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 40);
      return `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/)[0] : ""} "${t}"`;
    };
    for (const el of document.querySelectorAll("select:not([multiple])")) {
      if (!visible(el)) continue;
      const pr = parseFloat(getComputedStyle(el).paddingRight);
      if (pr < 24) out.push(`chevron cramped (${pr}px right padding): ${name(el)}`);
    }
    for (const el of document.querySelectorAll("button, select, a, label, .web-list-pill, .web-sec-count")) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.textOverflow === "ellipsis") continue;
      // Wider content than box: clipped when overflow hides it, spilling over its neighbours when it doesn't.
      if (el.scrollWidth > el.clientWidth + 1) out.push(`${cs.overflowX === "visible" ? "text spills out" : "text cut off"}: ${name(el)}`);
      const r = el.getBoundingClientRect();
      let scrolled = false;
      for (let a = el.parentElement; a; a = a.parentElement) {
        const ox = getComputedStyle(a).overflowX;
        // Only a container that scrolls sideways may hold content past the viewport on purpose.
        if ((ox === "auto" || ox === "scroll") && a.scrollWidth > a.clientWidth + 1) scrolled = true;
      }
      if (!scrolled && r.right > window.innerWidth + 1) out.push(`past the right edge: ${name(el)}`);
    }
    return out;
  });
  return found.map((p) => (where ? `${where}: ${p}` : p));
}

/**
 * Run the check before every screenshot `page` takes, adding each problem to
 * `problems` (the list a run's final "no page or console errors" check reads).
 */
export function checkLayoutOnScreenshots(page, problems, label = "") {
  const shot = page.screenshot.bind(page);
  page.screenshot = async (opts) => {
    const where = `${label}${opts?.path ? opts.path.split("/").pop() : "screenshot"}`;
    for (const p of await layoutProblems(page, where)) if (!problems.includes(`layout: ${p}`)) problems.push(`layout: ${p}`);
    return shot(opts);
  };
  return page;
}
