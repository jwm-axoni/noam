import { posix } from "node:path";
import { relAssetPath } from "../render/note-html.js";
import { stampLine, stampParts, type ExportStamp } from "./stamp.js";

/**
 * The Markdown export is the page's own text, byte for byte, with two
 * additions: the stamp as a quote line right under the frontmatter, and image
 * links pointed at the copies the archive carries (relative to the page's own
 * place in it), so the folder opens correctly in any Markdown editor.
 */

/** Byte offset just past a leading `---` frontmatter block, else 0. */
function frontmatterEnd(md: string): number {
  if (!md.startsWith("---\n")) return 0;
  const end = md.indexOf("\n---", 3);
  if (end === -1) return 0;
  const after = md.indexOf("\n", end + 1);
  return after === -1 ? md.length : after + 1;
}

export function stampMarkdown(md: string, stamp: ExportStamp | null): string {
  if (!stamp) return md;
  const at = frontmatterEnd(md);
  const { lead, rest } = stampParts(stamp);
  const line = `> **${lead}**${rest}. ${stamp.exported}.\n\n`;
  const head = md.slice(0, at);
  const sep = head !== "" && !head.endsWith("\n") ? "\n" : "";
  return head + sep + line + md.slice(at);
}

/** One-line form for callers that want the stamp without the quote. */
export { stampLine };

/**
 * Rewrite `![alt](src)` whose src is a vault path in `included` to a path
 * relative to `notePath` (both vault-relative), outside fenced code.
 */
export function relinkImages(md: string, notePath: string, included: Set<string>): string {
  const dir = posix.dirname(notePath);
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
      return line.replace(/(!\[[^\]\n]*\]\()(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?\))/g, (m, open: string, src: string, close: string) => {
        const raw = src.startsWith("<") ? src.slice(1, -1) : src;
        let decoded = raw;
        try {
          decoded = decodeURI(raw);
        } catch {
          /* keep raw */
        }
        const rel = relAssetPath(decoded);
        if (!rel || !included.has(rel)) return m;
        const target = posix.relative(dir === "." ? "" : dir, rel) || rel;
        return `${open}<${target}>${close}`;
      });
    })
    .join("\n");
}
