// Link activation for the browser's note view. Pure: no DOM, so every
// decision (which scheme may leave the app, which note a link names) is
// unit-tested in Node. `LiveNote` wires the results to `window.open` and
// the web router.

import type { NoteTitle } from "../lib/ipc";
import { resolveVaultReference } from "../lib/fileTypes/assetResolver";
import type { WebTreeNote } from "./tree";

/** The only schemes a link may open outside the app, in a new tab. */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * `href` as an absolute URL that may open in a new tab, or null. Only
 * http(s) and mailto pass; `javascript:`, `data:`, `file:` and every other
 * scheme are refused, as is anything `URL` cannot parse.
 */
export function externalLinkUrl(href: string): string | null {
  // Only a destination that STARTS with the scheme counts: `URL` would trim
  // leading whitespace/control characters and turn " javascript:x" into a
  // script URL, and the editor hands us the raw destination.
  if (!/^(https?|mailto):/i.test(href)) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return EXTERNAL_PROTOCOLS.has(url.protocol) ? url.href : null;
}

const lower = (s: string) => s.toLowerCase();
const stripMd = (s: string) => s.replace(/\.md$/i, "");
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/**
 * The note a `[[wikilink]]` target names, by the desktop index's rule
 * (`index.rs resolve_wikilink`): the full vault-relative path first, then the
 * basename anywhere in the tree, both case-insensitive. `|alias` and
 * `#heading` are ignored. The web build has no frontmatter titles, so the
 * desktop's third step (by title) has nothing to look at here.
 */
export function resolveWikilink<N extends Pick<WebTreeNote, "path"> = WebTreeNote>(notes: readonly N[], target: string): N | null {
  const name = stripMd(target.split("|")[0].split("#")[0].trim());
  if (!name) return null;
  const full = lower(`${name}.md`);
  const byPath = notes.find((n) => lower(n.path) === full);
  if (byPath) return byPath;
  const base = lower(`${basename(name)}.md`);
  return notes.find((n) => lower(basename(n.path)) === base) ?? null;
}

export type LinkAction =
  | { kind: "external"; url: string }
  | { kind: "note"; docId: string }
  | { kind: "ignored" };

/**
 * What activating an ordinary `[label](destination)` in `documentPath` does:
 * open an http(s)/mailto URL in a new tab, open the vault note the relative
 * (or root-relative) path names, or nothing at all. A path without `.md`
 * also matches the note of that name, the way people write links to notes.
 */
export function decideMarkdownLink(
  notes: readonly WebTreeNote[],
  documentPath: string,
  href: string,
): LinkAction {
  const url = externalLinkUrl(href);
  if (url) return { kind: "external", url };
  const reference = resolveVaultReference({ documentPath, source: href });
  if (!reference) return { kind: "ignored" };
  const wanted = lower(reference.path);
  const hit =
    notes.find((n) => lower(n.path) === wanted) ??
    notes.find((n) => lower(n.path) === `${wanted}.md`);
  return hit ? { kind: "note", docId: hit.docId } : { kind: "ignored" };
}

/** The tree's notes as the editor's title list (for `[[` link rendering). */
export function noteTitles(notes: readonly WebTreeNote[]): NoteTitle[] {
  return notes.map((n) => ({ id: n.docId, path: n.path, title: n.label }));
}
