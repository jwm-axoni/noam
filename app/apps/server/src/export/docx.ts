import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ILevelsOptions,
  type INumberingOptions,
  type ParagraphChild,
} from "docx";
import { BRAND_NAME } from "../brand.js";
import { opensWithH1, type Block, type Run } from "./model.js";
import { fitWithin, sniffImage } from "./images.js";
import { stampLine, stampParts, type ExportStamp } from "./stamp.js";

/**
 * Word (.docx) writer over the export block model. Real Word structure, not
 * a picture of the page: built-in Heading 1–6 styles (so Word's navigation
 * pane and table of contents work), native bullet and numbered lists,
 * tables, embedded images and live hyperlinks. The stamp opens the document
 * and repeats in every page footer with the page number.
 */

export interface DocxInput {
  title: string;
  blocks: Block[];
  stamp: ExportStamp | null;
  /** Vault-relative path → image bytes the exporter may read. */
  images: Map<string, Buffer>;
}

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

const MONO = "Consolas";
const STAMP_COLOR: Record<ExportStamp["status"], string> = {
  approved: "2F7A4B",
  reviewed: "2F7A4B",
  needs_review: "9A5B00",
  draft: "6F6D68",
  unverified: "6F6D68",
};
// Usable width of a Letter/A4 page at Word's default 1" margins, in pixels at 96 dpi.
const MAX_IMAGE_W = 600;
const MAX_IMAGE_H = 800;

function textRuns(runs: Run[], base: { size?: number; color?: string } = {}): ParagraphChild[] {
  const out: ParagraphChild[] = [];
  for (const r of runs) {
    const lines = r.text.split("\n");
    const pieces = lines.map(
      (line, i) =>
        new TextRun({
          text: line,
          bold: r.bold,
          italics: r.italic,
          strike: r.strike,
          font: r.code ? MONO : undefined,
          size: base.size,
          color: r.link ? "3A6EA5" : base.color,
          underline: r.link ? {} : undefined,
          break: i > 0 ? 1 : undefined,
        }),
    );
    if (r.link) out.push(new ExternalHyperlink({ link: r.link, children: pieces }));
    else out.push(...pieces);
  }
  return out;
}

class Builder {
  readonly children: Array<Paragraph | Table> = [];
  readonly numbering: Array<INumberingOptions["config"][number]> = [];
  private lists = 0;

  constructor(private readonly images: Map<string, Buffer>) {}

  private orderedReference(start: number): string {
    const reference = `ol-${this.lists++}`;
    const levels: ILevelsOptions[] = Array.from({ length: 9 }, (_, level) => ({
      level,
      format: [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN][level % 3],
      text: `%${level + 1}.`,
      start: level === 0 ? start : 1,
      alignment: AlignmentType.START,
      style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
    }));
    this.numbering.push({ reference, levels });
    return reference;
  }

  add(blocks: Block[], ctx: { quote?: boolean; listLevel?: number } = {}): void {
    for (const b of blocks) this.block(b, ctx);
  }

  private quoteProps(ctx: { quote?: boolean }) {
    return ctx.quote
      ? {
          indent: { left: 360 },
          border: { left: { style: BorderStyle.SINGLE, size: 12, color: "DEDCD8", space: 8 } },
        }
      : {};
  }

  private block(b: Block, ctx: { quote?: boolean; listLevel?: number }): void {
    const q = this.quoteProps(ctx);
    switch (b.kind) {
      case "heading":
        this.children.push(new Paragraph({ heading: HEADINGS[b.level - 1], children: textRuns(b.runs), ...q }));
        break;
      case "paragraph":
        this.children.push(
          new Paragraph({
            children: textRuns(b.runs, ctx.quote ? { color: "6F6D68" } : {}),
            spacing: { after: 160 },
            ...q,
          }),
        );
        break;
      case "image": {
        const data = b.relPath ? this.images.get(b.relPath) : undefined;
        const info = data ? sniffImage(data) : null;
        if (data && info) {
          const size = fitWithin(info.width, info.height, MAX_IMAGE_W, MAX_IMAGE_H);
          this.children.push(
            new Paragraph({
              children: [
                new ImageRun({
                  type: info.kind,
                  data,
                  transformation: size,
                  altText: { name: b.alt || "image", description: b.alt || "", title: b.alt || "" },
                }),
              ],
              spacing: { after: 160 },
              ...q,
            }),
          );
        } else {
          this.children.push(
            new Paragraph({
              children: [new TextRun({ text: `[Image: ${b.alt || b.relPath || "not available"}]`, italics: true, color: "A3A19C" })],
              ...q,
            }),
          );
        }
        break;
      }
      case "list": {
        const ref = b.ordered ? this.orderedReference(b.start) : null;
        this.list(b, ref, ctx.listLevel ?? 0, ctx);
        break;
      }
      case "quote":
        this.add(b.blocks, { ...ctx, quote: true });
        break;
      case "code":
        this.children.push(
          new Paragraph({
            shading: { type: ShadingType.CLEAR, fill: "F4F3F1", color: "auto" },
            spacing: { after: 160 },
            children: b.text.split("\n").map((line, i) => new TextRun({ text: line, font: MONO, size: 19, break: i > 0 ? 1 : undefined })),
            ...q,
          }),
        );
        break;
      case "table": {
        const cols = Math.max(b.header.length, ...b.rows.map((r) => r.length), 1);
        const align = (i: number) =>
          b.align[i] === "center" ? AlignmentType.CENTER : b.align[i] === "right" ? AlignmentType.RIGHT : AlignmentType.START;
        const row = (cells: Run[][], header: boolean) =>
          new TableRow({
            tableHeader: header,
            children: Array.from({ length: cols }, (_, i) =>
              new TableCell({
                shading: header ? { type: ShadingType.CLEAR, fill: "F7F7F5", color: "auto" } : undefined,
                children: [
                  new Paragraph({
                    alignment: align(i),
                    children: textRuns((cells[i] ?? []).map((r) => (header ? { ...r, bold: true } : r))),
                  }),
                ],
              }),
            ),
          });
        this.children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            margins: { top: 60, bottom: 60, left: 100, right: 100 },
            rows: [row(b.header, true), ...b.rows.map((r) => row(r, false))],
          }),
        );
        this.children.push(new Paragraph({ children: [] }));
        break;
      }
      case "rule":
        this.children.push(
          new Paragraph({
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "DEDCD8", space: 1 } },
            children: [],
          }),
        );
        break;
    }
  }

  private list(b: Extract<Block, { kind: "list" }>, ref: string | null, level: number, ctx: { quote?: boolean }): void {
    const lvl = Math.min(level, 8);
    for (const item of b.items) {
      const box = item.checked === null ? [] : [new TextRun({ text: item.checked ? "☑ " : "☐ " })];
      this.children.push(
        new Paragraph({
          ...(ref ? { numbering: { reference: ref, level: lvl } } : { bullet: { level: lvl } }),
          children: [...box, ...textRuns(item.runs)],
          ...this.quoteProps(ctx),
        }),
      );
      for (const child of item.children) {
        if (child.kind === "list") {
          const childRef = child.ordered ? this.orderedReference(child.start) : null;
          this.list(child, childRef, level + 1, ctx);
        } else {
          this.block(child, { ...ctx, listLevel: level + 1 });
        }
      }
    }
  }
}

export async function renderDocx(input: DocxInput): Promise<Buffer> {
  const b = new Builder(input.images);
  const head: Paragraph[] = [];
  if (input.stamp) {
    head.push(
      new Paragraph({
        shading: { type: ShadingType.CLEAR, fill: "F7F7F5", color: "auto" },
        border: {
          top: { style: BorderStyle.SINGLE, size: 4, color: "DEDCD8", space: 4 },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: "DEDCD8", space: 4 },
          left: { style: BorderStyle.SINGLE, size: 4, color: "DEDCD8", space: 4 },
          right: { style: BorderStyle.SINGLE, size: 4, color: "DEDCD8", space: 4 },
        },
        spacing: { after: 240 },
        children: [
          new TextRun({ text: stampParts(input.stamp).lead, bold: true, color: STAMP_COLOR[input.stamp.status], size: 18 }),
          new TextRun({ text: stampParts(input.stamp).rest, color: "6F6D68", size: 18 }),
          new TextRun({ text: input.stamp.exported, color: "A3A19C", size: 16, break: 1 }),
        ],
      }),
    );
  }
  // A page that opens with its own H1 already has its title.
  if (!opensWithH1(input.blocks)) {
    head.push(new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun({ text: input.title })] }));
  }
  b.add(input.blocks);

  const footerText = input.stamp ? stampLine(input.stamp) : `Exported from ${BRAND_NAME}`;
  const doc = new Document({
    creator: BRAND_NAME,
    title: input.title,
    description: input.stamp ? stampLine(input.stamp) : undefined,
    styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
    numbering: { config: b.numbering },
    sections: [
      {
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                children: [
                  new TextRun({ text: `${footerText}  ·  Page `, size: 16, color: "A3A19C" }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 16, color: "A3A19C" }),
                  new TextRun({ text: " of ", size: 16, color: "A3A19C" }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 16, color: "A3A19C" }),
                ],
              }),
            ],
          }),
        },
        children: [...head, ...b.children],
      },
    ],
  });
  return Packer.toBuffer(doc);
}
