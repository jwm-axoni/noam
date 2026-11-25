import { posix } from "node:path";
import { resolveImagePath } from "./model.js";
import { stampLine, stampParts, type ExportStamp } from "./stamp.js";

/**
 * The Markdown export is the page's own text, byte for byte, with two
 * additions: the stamp as a quote line right under the frontmatter, and image
 * links pointed at the copies the archive carries (relative to the page's own
 * place in it), so the folder opens correctly in any Markdown editor.
 */

/** Offset just past a leading `---` frontmatter block (LF or CRLF), else 0. */
function frontmatterEnd(md: string): number {
  const open = /^---\r?\n/.exec(md);
  if (!open) return 0;
  const close = /\r?\n---[ \t]*(\r?\n|$)/.exec(md.slice(open[0].length - 1));
  if (!close) return 0;
  return open[0].length - 1 + close.index + close[0].length;
}

export function stampMarkdown(md: string, stamp: ExportStamp | null): string {
  if (!stamp) return md;
  const at = frontmatterEnd(md);
  const { lead, rest } = stampParts(stamp);
  const eol = /\r\n/.test(md.slice(0, at || md.length)) ? "\r\n" : "\n";
  const line = `> **${lead}**${rest}. ${stamp.exported}.${eol}${eol}`;
  const head = md.slice(0, at);
  const sep = head !== "" && !head.endsWith("\n") ? eol : "";
  return head + sep + line + md.slice(at);
}

/** One-line form for callers that want the stamp without the quote. */
export { stampLine };

/** The archive entry a link destination points at, or null to leave it alone. */
function target(src: string, notePath: string, dir: string, links: Map<string, string>): string | null {
  const vaultPath = resolveImagePath(src.startsWith("<") ? src.slice(1, -1) : src, notePath);
  const entry = vaultPath ? links.get(vaultPath) : undefined;
  if (!entry) return null;
  const rel = posix.relative(dir === "." ? "" : dir, entry) || entry;
  // A destination is a URL: `photo#1.png` must not read as a fragment.
  return rel
    .split("/")
    .map((seg) => (seg === ".." ? seg : encodeURIComponent(seg)))
    .join("/");
}

/**
 * Point image links at the archive's copies, outside fenced code: inline
 * `![alt](src)` and reference definitions `[id]: src` (which `![alt][id]`
 * uses). Destinations resolve from `notePath` (the page's vault path, as the
 * editor resolves them), `links` maps a vault path to its entry name in the
 * archive, and `archivePath` is where the page itself sits there, so a name
 * the archive had to change (a folded character, a clash with a page) is
 * still found.
 */
export function relinkImages(md: string, notePath: string, archivePath: string, links: Map<string, string>): string {
  const dir = posix.dirname(archivePath);
  let fence: string | null = null;
  return md
    .split("\n")
    .map((line) => {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (fence === null) fence = f[1][0];
        else if (f[1][0] === fence) fence = null;
        return line;
      }
      if (fence !== null) return line;
      const def = /^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^>\n]+>|\S+)(.*)$/.exec(line);
      if (def) {
        const t = target(def[2], notePath, dir, links);
        return t ? `${def[1]}<${t}>${def[3]}` : line;
      }
      return line.replace(/(!\[[^\]\n]*\]\()(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?\))/g, (m, open: string, src: string, close: string) => {
        const t = target(src, notePath, dir, links);
        return t ? `${open}<${t}>${close}` : m;
      });
    })
    .join("\n");
}
