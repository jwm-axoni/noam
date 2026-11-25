/**
 * Plain-text previews shared by the Home feed (`portal/feed.ts`) and the
 * Needs review feed (`http/routes/governance.ts`). Callers decide WHICH text
 * is excerpted (approved vs live, governance); this only shapes it.
 */

/** A short plain-text preview of a note's markdown. */
export function excerptOf(markdown: string, max: number): string | null {
  let s = markdown.replace(/^\uFEFF/, "");
  // Frontmatter
  s = s.replace(/^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, "");
  s = s
    .replace(/```[\s\S]*?(```|$)/g, " ") // fenced code
    .replace(/%%[\s\S]*?(%%|$)/g, " ") // Obsidian comments
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/!\[\[[^\]]*\]\]/g, " ") // embeds
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/(^|\s)\^[A-Za-z0-9-]+(?=\s|$)/g, "$1") // block ids
    .replace(/^[ \t]*(#{1,6}|>+|[-*+]|\d+[.)])[ \t]+(\[[ xX]\][ \t]+)?/gm, "") // line markers
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, " ") // rules
    .replace(/(\*\*|__|==|~~|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length === 0) return null;
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The top-level folder of a vault-relative path, or null for a root note. */
export function teamOf(relPath: string): string | null {
  return relPath.includes("/") ? relPath.slice(0, relPath.indexOf("/")) : null;
}

/** Concurrent doc-state loads while excerpting one feed page. */
export const EXCERPT_CONCURRENCY = 8;

/** `items.map(fn)` with at most `limit` calls in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}
