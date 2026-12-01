/**
 * Which vault paths a note's text NAMES as an attachment, read the way the
 * editor resolves them (`desktop/src/lib/fileTypes/assetResolver.ts
 * resolveVaultReference`): every link or embed destination is pulled out of
 * the text whole, decoded and normalised against the note's own folder. The
 * attachment gates (`http-gates.ts`) compare these paths exactly, so a
 * destination that merely STARTS or ENDS like another file's path (`/archive/
 * attachments/cover.png`, `cover.png(1).png`) never names that file.
 *
 * Read:
 *  - Markdown links and images, `[..](dest)` and `![..](<dest with spaces>)`,
 *    with an optional title; reference definitions `[id]: dest`;
 *  - wikilinks and embeds, `[[target|alias]]` / `![[target#heading]]`;
 *  - HTML `src` / `href` / `poster` attributes;
 *  - frontmatter values (`noam_cover`, `noam_icon: "asset:…"`,
 *    `noam_cover_source`, any other value), which are vault-root paths.
 *
 * A destination that starts with `/` is from the vault root; `./` or `../`
 * from the note's folder only. A bare one (`attachments/x.png`) is read both
 * ways: from the note's folder, as the editor does, and from the root, as
 * these gates always have and as attachments are mostly named. Pure: no I/O.
 */

import { scalar } from "../render/presentation.js";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** One segment walk, as `assetResolver.ts normalizeSegments`. */
function normalize(base: string[], path: string, decode: boolean): string | null {
  const segments = [...base];
  for (const segment of path.split("/")) {
    let part = segment;
    if (decode) {
      try {
        part = decodeURIComponent(segment);
      } catch {
        // A malformed escape stays a literal file name character.
      }
    }
    if (/[\\/\u0000]/.test(part)) return null;
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments.join("/") : null;
}

/** CommonMark backslash escapes of ASCII punctuation, undone. */
function unescapeMarkdown(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Does every `%XX` in `path` decode, so the decoded path is the one it names? */
function decodesCleanly(path: string): boolean {
  if (!/%[0-9A-Fa-f]{2}/.test(path)) return false;
  return path.split("/").every((segment) => {
    try {
      decodeURIComponent(segment);
      return true;
    } catch {
      return false;
    }
  });
}

/** Add every path a URL-style destination names from folder `dir`. */
function addDestination(out: Set<string>, raw: string, dir: string[]): void {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//") || SCHEME.test(trimmed)) return;
  for (const variant of new Set([trimmed, unescapeMarkdown(trimmed)])) {
    const cut = [variant.indexOf("?"), variant.indexOf("#")].filter((i) => i >= 0);
    const path = variant.slice(0, cut.length ? Math.min(...cut) : variant.length);
    if (!path) continue;
    const rooted = path.startsWith("/");
    const dotted = /^\.\.?(?:\/|$)/.test(path);
    const resolved = normalize(rooted ? [] : dir, path, true);
    if (resolved) out.add(resolved);
    if (!rooted && !dotted) {
      const fromRoot = normalize([], path, true);
      if (fromRoot) out.add(fromRoot);
    }
    // The literal spelling, as the gates have always matched it, but only when
    // decoding did not settle what the path is: a `%` that is no escape
    // (`50%_off.png`) or a character the resolver refuses (`a\%b.png`). An
    // escape that decodes names ONLY its decoded file, so `chart%20final.png`
    // never also names a file literally called `chart%20final.png`.
    if (!dotted && !decodesCleanly(path)) {
      const literal = path.replace(/^\/+/, "");
      if (literal) out.add(literal);
    }
  }
}

/** A frontmatter value is a vault-root path, never decoded. */
function addPathValue(out: Set<string>, raw: string): void {
  let value = scalar(raw.trim());
  if (value?.startsWith("asset:")) value = value.slice("asset:".length);
  if (!value || SCHEME.test(value)) return;
  const resolved = normalize([], value.replace(/^\/+/, ""), false);
  if (resolved) out.add(resolved);
}

/**
 * The text's frontmatter values, read with the renderer's own scalar rule
 * (`render/presentation.ts scalar`: quotes undone, a trailing ` # comment`
 * dropped), plus each item of a flow list `[a, b]` or a block list `- a`.
 * Only the first 64 KB is read, as the renderer reads it.
 */
function frontmatterValues(text: string): string[] {
  const lines = text.slice(0, 64 * 1024).replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return [];
  const end = lines.indexOf("---", 1);
  if (end < 0) return [];
  const values: string[] = [];
  for (const line of lines.slice(1, end)) {
    let rest = line.trimStart();
    if (rest.startsWith("- ")) rest = rest.slice(2).trimStart();
    const key = /^[A-Za-z0-9_][A-Za-z0-9_. -]*:(?=\s|$)/.exec(rest);
    if (key) rest = rest.slice(key[0].length).trim();
    if (!rest) continue;
    if (rest.startsWith("[")) {
      const close = rest.lastIndexOf("]");
      if (close > 0) values.push(...rest.slice(1, close).split(","));
    } else {
      values.push(rest);
    }
  }
  return values;
}

/**
 * Every inline link destination, `[..](dest)` / `![..](<dest>)`, found in ONE
 * forward pass: a scan never goes back over text an earlier scan read, so a
 * line of ten thousand unterminated `](` costs what reading it once costs.
 */
function inlineDestinations(s: string): string[] {
  const out: string[] = [];
  let nextGt = -2; // cached index of the next ">" (-1: there is none)
  let i = s.indexOf("](");
  while (i >= 0) {
    let j = i + 2;
    while (s[j] === " " || s[j] === "\t") j++;
    let resume: number;
    if (s[j] === "<") {
      if (nextGt !== -1 && nextGt <= j) nextGt = s.indexOf(">", j + 1);
      if (nextGt < 0) break; // no ">" anywhere after: no later "<" can close either
      const dest = s.slice(j + 1, nextGt);
      if (!/[\n\r]/.test(dest)) out.push(dest);
      resume = nextGt + 1;
    } else {
      let depth = 0;
      let k = j;
      for (; k < s.length; k++) {
        const c = s[k];
        if (c === "\\" && k + 1 < s.length) {
          k++;
          continue;
        }
        if (c === " " || c === "\t" || c === "\n" || c === "\r") break;
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) break;
          depth--;
        }
      }
      if (k > j) out.push(s.slice(j, k));
      resume = Math.max(k, i + 2);
    }
    i = s.indexOf("](", resume);
  }
  return out;
}

/** Every `[[target]]` / `![[target|alias]]` target, in one forward pass. */
function wikiTargets(s: string): string[] {
  const out: string[] = [];
  let i = s.indexOf("[[");
  while (i >= 0) {
    const close = s.indexOf("]]", i + 2);
    if (close < 0) break; // nothing after this can close either
    const inner = s.slice(i + 2, close);
    // A link stays on one line and holds no "]"; an opener inside it is the
    // real start (`[[a [[b]]` links `b`).
    const opener = inner.lastIndexOf("[[");
    const target = opener >= 0 ? inner.slice(opener + 2) : inner;
    if (target && !/[\n\r\]]/.test(target)) out.push(target);
    i = s.indexOf("[[", close + 2);
  }
  return out;
}

/** Every vault path `text` names, read from a note whose folder is `noteDir` ('' = the root). */
export function referencedVaultPaths(text: string, noteDir: string): Set<string> {
  const out = new Set<string>();
  const dir = noteDir ? noteDir.split("/") : [];

  for (const value of frontmatterValues(text)) addPathValue(out, value);
  for (const dest of inlineDestinations(text)) addDestination(out, dest, dir);
  for (const m of text.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<([^>\n]*)>|(\S+))/gm)) {
    addDestination(out, m[1] ?? m[2] ?? "", dir);
  }
  for (const target of wikiTargets(text)) {
    addDestination(out, target.split("|")[0].split("#")[0].split("^")[0], dir);
  }
  for (const m of text.matchAll(/\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    addDestination(out, m[1] ?? m[2] ?? m[3] ?? "", dir);
  }
  return out;
}
