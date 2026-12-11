// Watches what a finger on the phone Inbox would land on, and tells the 400 ms rule's clock (`inboxPhoneModel.ts
// pressGate`) whenever it changes without the person scrolling. The three sources and the comparisons are in
// `inboxPhoneModel.ts` ("What is under the finger"); this file only reads the DOM.

import { coverChanges, coverPoints, placeMoved, type Box, type InboxPlace, type PressGate } from "./inboxPhoneModel";

/** The words a press can write with: a row's main word and every confirm, never a trigger. */
const WRITE_WORDS = ".web-inbox-act.is-main:not(.is-trigger)";

export interface UnderFinger {
  /** Looks again now: a pointer press began, and the 400 ms rule is about to be read for it. */
  flush(): void;
  stop(): void;
}

/**
 * A row's whole box, padding and border included: a ResizeObserver watches the content box by default, and padding
 * growing above the list never fired it (review round 3, found by turning (b) off).
 */
const BORDER_BOX: ResizeObserverOptions = { box: "border-box" };

const screenBox = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height];
};

/** Whether a Web Animation outside the Inbox is running to an end (a toast leaving, a sheet sliding); a loop is not. */
function animatingOutside(root: Element): boolean {
  return document.getAnimations().some((a) => {
    if (a.playState !== "running") return false;
    const end = Number(a.effect?.getComputedTiming().endTime ?? Infinity);
    const target = a.effect instanceof KeyframeEffect ? a.effect.target : null;
    return Number.isFinite(end) && !(target && root.contains(target));
  });
}

export function watchUnderFinger(root: HTMLElement, list: HTMLElement, gate: PressGate): UnderFinger {
  const moved = () => gate.moved();
  // (a) The rows: a row's height changes or a row comes or goes, and so does whatever sits above the list in the
  // column (the handle, the header, the tabs). The first sight of each row counts, so the list appearing starts it.
  const heights = new WeakMap<Element, number>();
  const sizes = new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height;
      if (heights.get(e.target) !== h) changed = true;
      heights.set(e.target, h);
    }
    if (changed) moved();
  });
  const watchRow = (n: Node) => {
    if (n instanceof Element) sizes.observe(n, BORDER_BOX);
  };
  list.childNodes.forEach(watchRow);
  for (let el: Element | null = list; el && el !== root; el = el.parentElement) {
    for (let above = el.previousElementSibling; above; above = above.previousElementSibling) sizes.observe(above, BORDER_BOX);
  }
  const rows = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach(watchRow);
      r.removedNodes.forEach((n) => n instanceof Element && sizes.unobserve(n));
    }
    moved();
  });
  rows.observe(list, { childList: true });

  // (b) The Inbox's place on the screen, read every frame: its box and its list's, the window and the visual
  // viewport. Page coordinates for an Inbox in the page flow, so the window's own scroll moves nothing; the list's
  // box is not moved by the list's own scroll, which is the person's.
  const fixed = getComputedStyle(root).position === "fixed";
  const pageBox = (el: Element): Box => {
    const [x, y, w, h] = screenBox(el);
    return fixed ? [x, y, w, h] : [x + window.scrollX, y + window.scrollY, w, h];
  };
  const placeNow = (): InboxPlace => {
    const vv = window.visualViewport;
    return {
      root: pageBox(root),
      list: pageBox(list),
      viewport: [window.innerWidth, window.innerHeight, vv ? vv.width * vv.scale : window.innerWidth, vv ? vv.height * vv.scale : window.innerHeight],
    };
  };

  // (c) What lies over the write words: hit-test each word's grid points and keep every element on top that is not
  // the Inbox's own. Looked at again whenever something outside the Inbox changed or is animating, and at a press;
  // and, without starting anything, a few times a second while the person scrolls, so a word scrolled under a toast
  // is known to be under it when the toast goes.
  const coverNow = (): Map<Element, Box> => {
    const out = new Map<Element, Box>();
    for (const word of root.querySelectorAll(WRITE_WORDS)) {
      if (word.closest("[inert]")) continue;
      for (const [x, y] of coverPoints(screenBox(word))) {
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit && !root.contains(hit) && !out.has(hit)) out.set(hit, screenBox(hit));
      }
    }
    return out;
  };
  /** An element's box now, while it is still drawn and still takes a press at its middle; else null. */
  const stillThere = (el: Element): Box | null => {
    if (!el.isConnected) return null;
    const box = screenBox(el);
    const top = document.elementFromPoint(box[0] + box[2] / 2, box[1] + box[3] / 2);
    return top && (top === el || el.contains(top)) ? box : null;
  };
  let outsideChanged = false;
  // When the newest change outside the Inbox was made (this callback runs right after it): a layer that came or went
  // with it is stamped then, not at the frame that looked (review round 5: stamp a move at its earliest honest time).
  let outsideAt = 0;
  const outside = new MutationObserver((records) => {
    if (!records.some((r) => !root.contains(r.target))) return;
    outsideChanged = true;
    outsideAt = performance.now();
  });
  outside.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  let scrolledAt = 0;
  const onScroll = () => {
    scrolledAt ||= performance.now();
  };
  list.addEventListener("scroll", onScroll, { passive: true });
  // The newest resize of the window or the visual viewport, by its event's own time: the Inbox's place changed then.
  let resizedAt = 0;
  const onResize = (e: Event) => {
    resizedAt = e.timeStamp;
  };
  window.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("resize", onResize);
  let lookedAt = performance.now();

  let place = placeNow();
  let cover = coverNow();
  const look = (always: boolean) => {
    // Each change is stamped when it is known to have happened, never earlier: a resize at its event, a layer at the
    // outside change it came with, anything else when this look sees it (an animation's step, a change found at a press).
    const now = performance.now();
    const since = lookedAt;
    lookedAt = now;
    const p = placeNow();
    const shifted = placeMoved(place, p);
    place = p;
    if (shifted) gate.moved(resizedAt > since ? resizedAt : now);
    const scrolled = scrolledAt > 0;
    const due = scrolled && now - scrolledAt >= 100;
    const animating = animatingOutside(root);
    if (!always && !shifted && !outsideChanged && !due && !animating) return;
    const coverAt = outsideChanged && outsideAt > since && !animating ? outsideAt : now;
    outsideChanged = false;
    const c = coverNow();
    // A look after the person's own scroll only replaces the last one: the words moved, not what lies over them.
    if (!scrolled || shifted) for (const box of coverChanges(cover, c, stillThere)) gate.movedOver(box, coverAt);
    scrolledAt = 0;
    cover = c;
  };
  let frame = requestAnimationFrame(function tick() {
    look(false);
    frame = requestAnimationFrame(tick);
  });
  moved();

  return {
    flush: () => look(true),
    stop: () => {
      cancelAnimationFrame(frame);
      list.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      sizes.disconnect();
      rows.disconnect();
      outside.disconnect();
    },
  };
}
