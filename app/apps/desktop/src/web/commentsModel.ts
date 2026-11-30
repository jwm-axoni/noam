// Inline comments in the browser build (picked option B: a Comments panel on
// the note rail). Every on-screen decision lives here, pure, so it is tested
// without a DOM: where a thread's highlight goes in the live text, which tab
// and order the threads show in, the relative times, how a body is drawn
// (mentions, [[links]]) and the "@" picker's query.
//
// A thread's anchor is the highlighted text plus a little text either side
// (`prefix`/`suffix`), and optionally `rel`: Yjs relative positions the web
// stores when it creates the thread, which follow the text through edits. The
// server never interprets `rel`; MCP-created threads have none.

import type { CommentThread, CommentAnchor } from "../lib/api";

export const MAX_QUOTE = 1000;
export const CONTEXT_CHARS = 32;

/** The anchor for a fresh selection [from, to) of `text`. */
export function anchorAt(text: string, from: number, to: number): Omit<CommentAnchor, "rel"> {
  return {
    quote: text.slice(from, to),
    prefix: text.slice(Math.max(0, from - CONTEXT_CHARS), from),
    suffix: text.slice(to, to + CONTEXT_CHARS),
  };
}

const HTML_TAGS =
  "a|abbr|b|br|code|del|div|em|font|i|img|ins|kbd|mark|p|s|small|span|strike|strong|sub|sup|u|details|summary|iframe|script|style";

// A known tag name, then only well-formed attributes, so `a<b && c>d` is text.
const HTML_TAG_RE = new RegExp(
  `</?(?:${HTML_TAGS})(?:\\s+[\\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\\s<>"']+))?)*\\s*/?>`,
  "gi",
);

/**
 * The quote as a reader sees it: the stored anchor stays the raw markdown (it
 * is what `findQuote` searches for, and what MCP agents get back), but the
 * panel shows the words without the syntax around them, so a heading reads
 * "Rollout plan", not "## Rollout plan", and a link reads as its label. Falls
 * back to the raw quote when stripping would leave nothing (a selection of
 * only markers).
 */
export function quoteDisplayText(quote: string): string {
  const lines = quote.split(/\r?\n/).map((line) => {
    let l = line;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) return ""; // horizontal rule
    if (/^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-*:?\s*\|?\s*$/.test(l)) return ""; // table divider
    l = l.replace(/^\s{0,3}#{1,6}\s+/, ""); // heading
    l = l.replace(/^(\s*>\s?)+/, ""); // blockquote / callout
    l = l.replace(/^\[!\w+\][+-]?\s*/, ""); // callout type, [!note]
    l = l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, ""); // list item, task box
    l = l.replace(/^\s*\[[ xX]\]\s+/, ""); // task box without its dash (partial selection)
    if (/^\s*\|.*\|\s*$/.test(l)) l = l.trim().slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean).join(" · "); // table row
    return l;
  });
  // Escapes and code spans are literal text: park them out of the markers' way.
  const parked: string[] = [];
  const park = (text: string) => `\u0000${parked.push(text) - 1}\u0001`;
  let t = lines
    .filter((l) => l.trim().length > 0)
    .join(" ")
    .replace(/[\u0000\u0001]/g, "")
    .replace(/(`+)([^`]+?)\1/g, (_, _ticks: string, code: string) => park(code)) // inline code, backslashes literal
    .replace(/\\([\\`*_{}\[\]()#+\-.!|~=<>%])/g, (_, c: string) => park(c));
  t = t
    .replace(/%%[\s\S]*?%%/g, "") // hidden comments
    .replace(HTML_TAG_RE, "") // inline HTML tags, known names only
    .replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1") // embeds
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2") // [[target|alias]]
    .replace(/\[\[([^\]]+)\]\]/g, "$1") // [[target]]
    .replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1") // image
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1") // link, one level of (…) in its URL
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1") // bold
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1$2") // bold, never a __dunder__ inside a word
    .replace(/(^|[^\w*])([*_])(?=\S)([\s\S]*?\S)\2(?![\w*])/g, "$1$3") // italic
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1") // strikethrough
    .replace(/==(?=\S)([\s\S]*?\S)==/g, "$1") // highlight
    .replace(/^(\*\*|~~)(?=\S)|(?<=\S)(\*\*|~~)$/g, "") // an unpaired marker cut by the selection edge
    .replace(/\u0000(\d+)\u0001/g, (_, i: string) => parked[Number(i)] ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 0 ? t : quote;
}

/** Why a selection cannot become a comment, in plain words; null when it can. */
export function selectionProblem(text: string): string | null {
  if (text.trim().length === 0) return "Select some text to comment on.";
  if (text.length > MAX_QUOTE) return `Select less text to comment on (at most ${MAX_QUOTE} characters).`;
  return null;
}

/**
 * Find `quote` in `text`, the server's `findQuote` rule: one occurrence wins
 * outright; with several, the one whose surroundings match `prefix`/`suffix`
 * best wins, and a tie is ambiguous.
 */
export function findQuote(text: string, quote: string, prefix = "", suffix = ""): number | null {
  if (!quote) return null;
  const hits: number[] = [];
  for (let i = text.indexOf(quote); i !== -1 && hits.length <= 10_000; i = text.indexOf(quote, i + 1)) hits.push(i);
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0];
  const score = (i: number) => {
    let s = 0;
    const before = text.slice(Math.max(0, i - prefix.length), i);
    for (let k = 1; k <= prefix.length && before.endsWith(prefix.slice(prefix.length - k)); k++) s++;
    const after = text.slice(i + quote.length, i + quote.length + suffix.length);
    for (let k = 1; k <= suffix.length && after.startsWith(suffix.slice(0, k)); k++) s++;
    return s;
  };
  let best = -1;
  let at: number[] = [];
  for (const i of hits) {
    const s = score(i);
    if (s > best) {
      best = s;
      at = [i];
    } else if (s === best) at.push(i);
  }
  return at.length === 1 && best > 0 ? at[0] : null;
}

export type Placement = { from: number; to: number } | null;

/**
 * Where a thread's highlight goes in `text` now. The stored relative positions
 * win while they still span non-empty text (they follow edits inside the
 * quote too); otherwise the quote is searched for; otherwise it is orphaned
 * (null): the text it was on is gone. A whole-page thread has no placement.
 */
export function placeAnchor(
  text: string,
  anchor: CommentAnchor,
  resolveRel?: (rel: string) => { from: number; to: number } | null,
): Placement {
  if (anchor.quote === null) return null;
  if (anchor.rel && resolveRel) {
    const r = resolveRel(anchor.rel);
    if (r && r.from < r.to && r.to <= text.length && text.slice(r.from, r.to).trim().length > 0) return r;
  }
  const at = findQuote(text, anchor.quote, anchor.prefix, anchor.suffix);
  return at === null ? null : { from: at, to: at + anchor.quote.length };
}

export type ThreadTab = "open" | "resolved";
export type ThreadOrder = "newest" | "page";

export function threadCounts(threads: readonly CommentThread[]): { open: number; resolved: number } {
  let open = 0;
  for (const t of threads) if (!t.resolved) open++;
  return { open, resolved: threads.length - open };
}

/**
 * The threads one tab shows, in the chosen order. "Page order" sorts by where
 * the highlight sits now; whole-page threads lead, orphaned ones trail.
 */
export function visibleThreads(
  threads: readonly CommentThread[],
  tab: ThreadTab,
  order: ThreadOrder,
  placements: ReadonlyMap<string, Placement>,
): CommentThread[] {
  const list = threads.filter((t) => (tab === "open" ? !t.resolved : !!t.resolved));
  const last = (t: CommentThread) => t.comments[t.comments.length - 1]?.createdAt ?? t.createdAt;
  if (order === "newest") {
    return list.sort((a, b) => (last(a) < last(b) ? 1 : last(a) > last(b) ? -1 : 0));
  }
  const key = (t: CommentThread) => {
    if (t.anchor.quote === null) return -1;
    const p = placements.get(t.id);
    return p ? p.from : Number.MAX_SAFE_INTEGER;
  };
  return list.sort((a, b) => key(a) - key(b) || (a.createdAt < b.createdAt ? -1 : 1));
}

/** "just now", "5m ago", "2h ago", "Yesterday", "Nov 22", "Nov 22, 2025". */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const s = Math.round((now.getTime() - then.getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86_400 && then.getDate() === now.getDate()) return `${Math.round(s / 3600)}h ago`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (then.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  const sameYear = then.getFullYear() === now.getFullYear();
  return then.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** A thread card's small header line: "Comment · 2 replies". */
export function threadMeta(t: CommentThread): string {
  const replies = t.comments.length - 1;
  return replies === 0 ? "Comment" : `Comment · ${replies} ${replies === 1 ? "reply" : "replies"}`;
}

/** The collapsed card's footer: "1 reply · Amara Okafor". */
export function replySummary(t: CommentThread): string | null {
  const replies = t.comments.slice(1);
  if (replies.length === 0) return null;
  const names = [...new Set(replies.map((c) => c.author.name))];
  const shown = names.slice(0, 2).join(", ") + (names.length > 2 ? ` +${names.length - 2}` : "");
  return `${replies.length} ${replies.length === 1 ? "reply" : "replies"} · ${shown}`;
}

export type BodySegment =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string; userId: string }
  | { kind: "link"; text: string; target: string };

/**
 * A comment body as segments: `@Name` for each stored mention, `[[target]]`
 * and `[[target|label]]` as links, the rest plain text (never HTML).
 */
export function bodySegments(body: string, mentions: readonly { userId: string; name: string }[]): BodySegment[] {
  const names = [...mentions].sort((a, b) => b.name.length - a.name.length);
  const out: BodySegment[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ kind: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < body.length) {
    if (body.startsWith("[[", i)) {
      const end = body.indexOf("]]", i + 2);
      const inner = end === -1 ? "" : body.slice(i + 2, end);
      if (end !== -1 && inner.trim() && !inner.includes("\n") && !inner.includes("[")) {
        flush();
        const [target, label] = inner.split("|");
        out.push({ kind: "link", text: (label ?? target).trim(), target: target.trim() });
        i = end + 2;
        continue;
      }
    }
    if (body[i] === "@" && (i === 0 || /\s|\(/.test(body[i - 1]))) {
      const hit = names.find((m) => body.startsWith(m.name, i + 1));
      if (hit) {
        flush();
        out.push({ kind: "mention", text: `@${hit.name}`, userId: hit.userId });
        i += 1 + hit.name.length;
        continue;
      }
    }
    buf += body[i];
    i++;
  }
  flush();
  return out;
}

/**
 * The "@" picker: when the caret sits right after `@query` (the `@` at the
 * start or after whitespace, the query without a newline), the query and
 * where the `@` is; else null.
 */
export function mentionQuery(value: string, caret: number): { query: string; at: number } | null {
  const upto = value.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upto[at - 1])) return null;
  const query = upto.slice(at + 1);
  if (query.length > 40 || /[\n@]/.test(query) || /\s{2}/.test(query)) return null;
  return { query, at };
}

export interface MentionCandidate {
  userId: string;
  name: string;
}

/** People matching the query: name starts with it first, then contains it; at most 6. */
export function mentionMatches(people: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.toLowerCase();
  const starts = people.filter((p) => p.name.toLowerCase().startsWith(q));
  const contains = people.filter((p) => !p.name.toLowerCase().startsWith(q) && p.name.toLowerCase().includes(q));
  return [...starts, ...contains].slice(0, 6);
}

/** Insert a picked mention in place of `@query`. Returns the new value and caret. */
export function insertMention(
  value: string,
  caret: number,
  at: number,
  person: MentionCandidate,
): { value: string; caret: number } {
  const inserted = `@${person.name} `;
  const next = value.slice(0, at) + inserted + value.slice(caret);
  return { value: next, caret: at + inserted.length };
}

/** The mentions a body still contains when it is sent (a deleted "@Name" drops). */
export function mentionsInBody(body: string, picked: readonly MentionCandidate[]): string[] {
  const ids = new Set<string>();
  for (const p of picked) if (body.includes(`@${p.name}`)) ids.add(p.userId);
  return [...ids];
}

/** The initials an avatar shows: "Marcus Reed" → "MR", "priya" → "PR". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** Text on a coloured avatar: dark on a light colour, white otherwise. */
export function textOnColor(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#fff";
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.62 ? "#2b2a27" : "#fff";
}

/** The tag beside an author's name: agents always, people only when via MCP. */
export function authorTag(c: { author: { kind: "human" | "agent" }; via: "web" | "mcp" }): string | null {
  if (c.author.kind === "agent") return "Agent · via MCP";
  return c.via === "mcp" ? "via MCP" : null;
}
