import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import { BRAND_NAME } from "../brand.js";
import { opensWithH1, type Block, type Run } from "./model.js";
import { fitWithin, sniffImage } from "./images.js";
import { stampLine, stampParts, type ExportStamp } from "./stamp.js";

/**
 * PDF writer over the export block model, on pdfkit's built-in Helvetica and
 * Courier. Those standard fonts carry Windows-1252 only, so text is folded to
 * it first (`toWinAnsi`): smart quotes, dashes and common symbols survive,
 * arrows and check boxes get ASCII stand-ins, anything else becomes "?".
 * Known gap: pages in non-Latin scripts (Hebrew, CJK, Cyrillic) need the Word
 * or Markdown export until a Unicode font is bundled.
 */

/** Largest image (in pixels) a PDF export decodes: 4096 x 4096. */
export const PDF_MAX_IMAGE_PIXELS = 4096 * 4096;

// pdfkit decodes a PNG with `new PNG(buf)` from its own png-js. Asking that
// SAME parser for the size means our cap and the decoder can never read two
// different headers (a second IHDR, an IHDR of odd length, a negative chunk
// length that walks backwards: png-js's view is the only one that matters).
const pdfkitRequire = createRequire(createRequire(import.meta.url).resolve("pdfkit"));
const PNG = pdfkitRequire("png-js") as new (data: Buffer) => { width: number; height: number };

/** The pixel size pdfkit will decode, or null when it cannot read the file. */
export function pdfImageSize(data: Buffer, kind: "png" | "jpg", sniffed: { width: number; height: number }) {
  if (kind !== "png") return sniffed; // JPEG is embedded as DCT, never decoded
  try {
    const png = new PNG(data);
    return Number.isFinite(png.width) && Number.isFinite(png.height) && png.width > 0 && png.height > 0
      ? { width: png.width, height: png.height }
      : null;
  } catch {
    return null;
  }
}

export interface PdfInput {
  title: string;
  blocks: Block[];
  stamp: ExportStamp | null;
  images: Map<string, Buffer>;
}

// Code points Windows-1252 places in 0x80–0x9F; everything else it holds is Latin-1.
const CP1252_EXTRA = new Set(
  "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ".split("").map((c) => c.codePointAt(0)!),
);
const FOLD: Record<string, string> = {
  "→": "->",
  "←": "<-",
  "↔": "<->",
  "⇒": "=>",
  "≤": "<=",
  "≥": ">=",
  "≠": "!=",
  "☐": "[ ]",
  "☑": "[x]",
  "✓": "v",
  "✔": "v",
  "✗": "x",
  " ": " ",
  " ": " ",
  "​": "",
  "‑": "-",
  "−": "-",
};

export function toWinAnsi(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFC")) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\n" || ch === "\t") out += ch === "\t" ? "    " : ch;
    else if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) || CP1252_EXTRA.has(cp)) out += ch;
    else if (FOLD[ch] !== undefined) out += FOLD[ch];
    else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    else {
      // Strip accents the decomposed form can carry (e.g. "ő" → "o"), else "?".
      const base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
      const b = base.codePointAt(0) ?? 0;
      out += base.length === 1 && b >= 0x20 && b <= 0xff ? base : "?";
    }
  }
  return out;
}

type Doc = InstanceType<typeof PDFDocument>;

const INK = "#2b2a27";
const MUTED = "#6f6d68";
const FAINT = "#a3a19c";
const LINE = "#dedcd8";
const LINK = "#3a6ea5";
const STAMP_INK: Record<ExportStamp["status"], string> = {
  approved: "#2f7a4b",
  reviewed: "#2f7a4b",
  needs_review: "#9a5b00",
  draft: MUTED,
  unverified: MUTED,
};
const HEADING_SIZE = [22, 18, 15, 13, 12, 11];
const BODY = 11;
const MARGIN = 56;
const FOOTER_SPACE = 28;

function font(r: Run): string {
  if (r.code) return "Courier";
  if (r.bold && r.italic) return "Helvetica-BoldOblique";
  if (r.bold) return "Helvetica-Bold";
  if (r.italic) return "Helvetica-Oblique";
  return "Helvetica";
}

/** Write runs as one flowing paragraph at the current position. */
function runs(doc: Doc, list: Run[], opts: { size: number; color?: string; x?: number; width?: number; align?: "left" | "center" | "right"; bold?: boolean }): void {
  const items = list.filter((r) => r.text !== "");
  if (items.length === 0) items.push({ text: " " });
  const x = opts.x ?? doc.page.margins.left;
  const width = opts.width ?? doc.page.width - doc.page.margins.left - doc.page.margins.right - (x - doc.page.margins.left);
  items.forEach((r, i) => {
    const last = i === items.length - 1;
    doc
      .font(font(opts.bold ? { ...r, bold: true } : r))
      .fontSize(r.code ? opts.size - 1 : opts.size)
      .fillColor(r.link ? LINK : (opts.color ?? INK));
    const text = toWinAnsi(r.text);
    const o = {
      continued: !last,
      link: r.link ?? null,
      underline: Boolean(r.link),
      strike: Boolean(r.strike),
      width,
      align: opts.align ?? "left",
      lineGap: 2,
    } as const;
    if (i === 0) doc.text(text, x, doc.y, o);
    else doc.text(text, o);
  });
}

function ensureRoom(doc: Doc, h: number): void {
  if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage();
}

function blocks(doc: Doc, list: Block[], images: Map<string, Buffer>, indent: number, quote: boolean): void {
  const left = doc.page.margins.left + indent;
  const width = doc.page.width - doc.page.margins.right - left;
  for (const b of list) {
    switch (b.kind) {
      case "heading": {
        const size = HEADING_SIZE[b.level - 1];
        ensureRoom(doc, size * 3);
        doc.moveDown(0.6);
        runs(doc, b.runs, { size, x: left, width, bold: true });
        doc.moveDown(0.3);
        break;
      }
      case "paragraph": {
        const top = doc.y;
        runs(doc, b.runs, { size: BODY, x: left + (quote ? 12 : 0), width: width - (quote ? 12 : 0), color: quote ? MUTED : INK });
        if (quote) doc.save().moveTo(left + 2, top).lineTo(left + 2, doc.y).lineWidth(2).strokeColor(LINE).stroke().restore();
        doc.moveDown(0.5);
        break;
      }
      case "image": {
        const data = b.relPath ? images.get(b.relPath) : undefined;
        const info = data ? sniffImage(data) : null;
        // pdfkit inflates a PNG to raw pixels, so a small file can claim a
        // huge canvas (a decompression bomb): past the cap it is a placeholder.
        let drawn = false;
        const px = data && info && info.kind !== "gif" ? pdfImageSize(data, info.kind, info) : null;
        if (data && px && px.width * px.height <= PDF_MAX_IMAGE_PIXELS) {
          // 72 pt per inch vs 96 px: draw at the image's natural CSS size, capped to the column.
          const size = fitWithin(px.width * 0.75, px.height * 0.75, width, 520);
          ensureRoom(doc, size.height + 8);
          try {
            doc.image(data, left, doc.y, { width: size.width, height: size.height });
            doc.y += size.height + 8;
            doc.x = doc.page.margins.left;
            drawn = true;
          } catch {
            /* a corrupt image falls back to its placeholder */
          }
        }
        if (!drawn) {
          runs(doc, [{ text: `[Image: ${b.alt || b.relPath || "not available"}]`, italic: true }], { size: BODY - 1, x: left, width, color: FAINT });
          doc.moveDown(0.4);
        }
        break;
      }
      case "list": {
        let n = b.start;
        for (const item of b.items) {
          const marker = item.checked !== null ? (item.checked ? "[x]" : "[ ]") : b.ordered ? `${n}.` : "•";
          n += 1;
          ensureRoom(doc, BODY * 2);
          const y = doc.y;
          doc.font("Helvetica").fontSize(BODY).fillColor(MUTED).text(marker, left, y, { width: 22, lineBreak: false });
          doc.y = y;
          runs(doc, item.runs, { size: BODY, x: left + 24, width: width - 24 });
          if (item.children.length > 0) {
            blocks(doc, item.children, images, indent + 24, quote);
            doc.moveDown(-0.35); // the nested list's own trailing gap is enough
          }
          doc.moveDown(0.15);
        }
        doc.moveDown(0.35);
        break;
      }
      case "quote":
        blocks(doc, b.blocks, images, indent, true);
        break;
      case "code": {
        doc.font("Courier").fontSize(BODY - 1.5);
        const text = toWinAnsi(b.text);
        for (const chunk of text.split("\n")) {
          ensureRoom(doc, BODY + 4);
          const top = doc.y;
          const h = doc.heightOfString(chunk || " ", { width: width - 16 }) + 2;
          doc.save().rect(left, top, width, h).fill("#f4f3f1").restore();
          doc.fillColor(INK).text(chunk || " ", left + 8, top + 1, { width: width - 16 });
          doc.y = top + h;
        }
        doc.moveDown(0.6);
        break;
      }
      case "table": {
        const cols = Math.max(b.header.length, ...b.rows.map((r) => r.length), 1);
        const colW = width / cols;
        const drawRow = (cells: Run[][], header: boolean) => {
          doc.fontSize(BODY - 1);
          const heights = Array.from({ length: cols }, (_, i) => {
            const t = toWinAnsi((cells[i] ?? []).map((r) => r.text).join("")) || " ";
            doc.font(header ? "Helvetica-Bold" : "Helvetica");
            return doc.heightOfString(t, { width: colW - 10 }) + 8;
          });
          const h = Math.max(...heights);
          ensureRoom(doc, h);
          const top = doc.y;
          for (let i = 0; i < cols; i++) {
            const x = left + i * colW;
            if (header) doc.save().rect(x, top, colW, h).fill("#f7f7f5").restore();
            doc.save().rect(x, top, colW, h).lineWidth(0.5).strokeColor(LINE).stroke().restore();
            doc.y = top + 4;
            runs(doc, cells[i] ?? [], {
              size: BODY - 1,
              x: x + 5,
              width: colW - 10,
              bold: header,
              align: b.align[i] === "center" ? "center" : b.align[i] === "right" ? "right" : "left",
            });
          }
          doc.y = top + h;
        };
        drawRow(b.header, true);
        for (const r of b.rows) drawRow(r, false);
        doc.x = doc.page.margins.left;
        doc.moveDown(0.8);
        break;
      }
      case "rule":
        ensureRoom(doc, 16);
        doc.moveDown(0.4);
        doc.save().moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.75).strokeColor(LINE).stroke().restore();
        doc.moveDown(0.6);
        break;
    }
  }
}

export function renderPdf(input: PdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: MARGIN + FOOTER_SPACE },
      bufferPages: true,
      info: {
        Title: toWinAnsi(input.title),
        Creator: BRAND_NAME,
        Producer: BRAND_NAME,
        ...(input.stamp ? { Subject: toWinAnsi(stampLine(input.stamp)) } : {}),
      },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      const width = doc.page.width - MARGIN * 2;
      if (input.stamp) {
        const s = input.stamp;
        const top = doc.y;
        doc.font("Helvetica-Bold").fontSize(9).fillColor(STAMP_INK[s.status]);
        const { lead, rest } = stampParts(s);
        doc.text(toWinAnsi(lead), MARGIN + 10, top + 8, { continued: true, width: width - 20 });
        doc.font("Helvetica").fillColor(MUTED).text(toWinAnsi(rest));
        doc.fontSize(8).fillColor(FAINT).text(toWinAnsi(s.exported), MARGIN + 10, doc.y + 2, { width: width - 20 });
        const h = doc.y - top + 8;
        doc.save().roundedRect(MARGIN, top, width, h, 4).lineWidth(0.75).strokeColor(LINE).stroke().restore();
        doc.y = top + h + 16;
      }
      // A page that opens with its own H1 already has its title.
      if (!opensWithH1(input.blocks)) {
        doc.font("Helvetica-Bold").fontSize(24).fillColor(INK).text(toWinAnsi(input.title), MARGIN, doc.y, { width });
        doc.moveDown(0.6);
      }
      blocks(doc, input.blocks, input.images, 0, false);

      // Footer on every page: the stamp line and "page x of n".
      const range = doc.bufferedPageRange();
      const footer = input.stamp ? stampLine(input.stamp) : `Exported from ${BRAND_NAME}`;
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0; // writing inside the margin must not add a page
        doc
          .font("Helvetica")
          .fontSize(7.5)
          .fillColor(FAINT)
          .text(toWinAnsi(`${footer}  ·  Page ${i - range.start + 1} of ${range.count}`), MARGIN, doc.page.height - MARGIN, {
            width,
            lineBreak: true,
            height: 24,
            ellipsis: true,
          });
        doc.page.margins.bottom = bottom;
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
