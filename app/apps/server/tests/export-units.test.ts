import { describe, expect, it } from "vitest";
import { imagePaths, resolveImagePath, parsePage, stripComments } from "../src/export/model.js";
import { relinkImages, stampMarkdown } from "../src/export/markdown.js";
import { pdfImageSize, toWinAnsi } from "../src/export/pdf.js";
import { fitWithin, sniffImage } from "../src/export/images.js";
import { pageTitle, safeSegment } from "../src/export/service.js";
import { safeTimeZone, stampLine, type ExportStamp } from "../src/export/stamp.js";
import { writeZip } from "../src/export/zip.js";
import { readZip } from "../src/sources/zip.js";
import { contentDisposition } from "../src/http/routes/export.js";

/** The pure pieces of page export: parsing, text folding, names, the zip. */

const approved: ExportStamp = {
  status: "approved",
  label: "Approved",
  detail: "Approved by Dana Ruiz on Mar 8, 2026",
  exported: "Exported from Noam on Nov 25, 2026 by Sam Owner",
};

describe("export model", () => {
  it("drops frontmatter and %% comments, keeps code untouched", () => {
    const md = "---\ntitle: x\n---\nkeep %%hide%% this\n%%\nwhole\nblock\n%%\n```\n%% in code %%\n```\n";
    expect(stripComments("a %%b%% c")).toBe("a  c");
    const blocks = parsePage(md);
    expect(blocks).toEqual([
      { kind: "paragraph", runs: [{ text: "keep  this" }] },
      { kind: "code", text: "%% in code %%" },
    ]);
  });

  it("a shorter or different fence inside a fence does not close it", () => {
    const md = "````\n```\n%% kept in code %%\n````\n%% hidden %%\nafter";
    expect(stripComments(md)).toBe("````\n```\n%% kept in code %%\n````\nafter");
    // A closing run with text after it is not a close either.
    expect(stripComments("```\n``` x\n%%c%%\n```\n%%d%%")).toBe("```\n``` x\n%%c%%\n```");
    expect(relinkImages("````\n```\n![a](/x.png)\n````\n![b](/x.png)", "HR/p.md", "HR/p.md", new Map([["x.png", "x.png"]]))).toBe(
      "````\n```\n![a](/x.png)\n````\n![b](<../x.png>)",
    );
  });

  it("links only http(s)/mailto, wikilinks show their alias, raw HTML stays text", () => {
    const [p] = parsePage("[a](https://x.y) [b](javascript:alert(1)) [[Target|Shown]] <b>hi</b>");
    expect(p).toEqual({
      kind: "paragraph",
      runs: [
        { text: "a", link: "https://x.y" },
        { text: " b Shown " },
        { text: "<b>" },
        { text: "hi" },
        { text: "</b>" },
      ].reduce<Array<{ text: string; link?: string }>>((acc, r) => {
        const last = acc[acc.length - 1];
        if (last && !last.link && !r.link) last.text += r.text;
        else acc.push({ ...r });
        return acc;
      }, []),
    });
  });

  it("resolves image paths from the page's folder, as the editor does", () => {
    expect(resolveImagePath("attachments/x.png", "HR/p.md")).toBe("HR/attachments/x.png");
    expect(resolveImagePath("../attachments/x.png", "HR/p.md")).toBe("attachments/x.png");
    expect(resolveImagePath("/attachments/a%20b.png?v=1#f", "HR/p.md")).toBe("attachments/a b.png");
    expect(resolveImagePath("../../x.png", "HR/p.md")).toBeNull();
    expect(resolveImagePath("//evil/x.png", "p.md")).toBeNull();
    expect(resolveImagePath("a%2Fb.png", "p.md")).toBeNull();
    const [img] = parsePage("![c](../c.png)", "HR/Sub/p.md");
    expect(img).toEqual({ kind: "image", relPath: "HR/c.png", alt: "c" });
  });

  it("lifts images out of paragraphs and only offers vault paths", () => {
    const blocks = parsePage("text ![a](attachments/a%20b.png) ![c](https://evil/x.png) ![d](../up.png)");
    expect(blocks.filter((b) => b.kind === "image")).toEqual([
      { kind: "image", relPath: "attachments/a b.png", alt: "a" },
      { kind: "image", relPath: null, alt: "c" },
      { kind: "image", relPath: null, alt: "d" },
    ]);
    expect(imagePaths(parsePage("> ![x](a.png)\n\n- ![y](b.png)\n  - ![z](a.png)"))).toEqual(["a.png", "b.png"]);
  });

  it("nested lists, tasks and tables", () => {
    const [list] = parsePage("- [x] done\n  1. sub\n- plain");
    expect(list).toMatchObject({
      kind: "list",
      ordered: false,
      items: [
        { runs: [{ text: "done" }], checked: true, children: [{ kind: "list", ordered: true, start: 1 }] },
        { runs: [{ text: "plain" }], checked: null, children: [] },
      ],
    });
    const [table] = parsePage("| a | b |\n|:-:|--:|\n| **1** | 2 |");
    expect(table).toMatchObject({ kind: "table", align: ["center", "right"], rows: [[[{ text: "1", bold: true }], [{ text: "2" }]]] });
  });
});

describe("markdown export", () => {
  it("puts the stamp under the frontmatter, without repeating the status", () => {
    expect(stampMarkdown("---\na: 1\n---\nBody", approved)).toBe(
      "---\na: 1\n---\n> **Approved** by Dana Ruiz on Mar 8, 2026. Exported from Noam on Nov 25, 2026 by Sam Owner.\n\nBody",
    );
    expect(stampMarkdown("Body", approved).startsWith("> **Approved** by")).toBe(true);
    // CRLF frontmatter stays first, and the stamp follows its line endings.
    const crlf = stampMarkdown("---\r\na: 1\r\n---\r\nBody", approved);
    expect(crlf.startsWith("---\r\na: 1\r\n---\r\n> **Approved**")).toBe(true);
    expect(crlf.endsWith(".\r\n\r\nBody")).toBe(true);
    expect(stampLine({ ...approved, status: "unverified", label: "Not verified", detail: "Never reviewed" })).toBe(
      "Not verified · Never reviewed. Exported from Noam on Nov 25, 2026 by Sam Owner.",
    );
  });

  it("relinks included images relative to the page, never inside code fences", () => {
    const md = "![a](../../attachments/x.png)\n![b](/attachments/x.png \"t\")\n```\n![c](/attachments/x.png)\n```\n![d](other.png)";
    expect(relinkImages(md, "HR/Policies/p.md", "HR/Policies/p.md", new Map([["attachments/x.png", "attachments/x.png"]]))).toBe(
      "![a](<../../attachments/x.png>)\n![b](<../../attachments/x.png> \"t\")\n```\n![c](/attachments/x.png)\n```\n![d](other.png)",
    );
    expect(relinkImages("![a](attachments/x.png)", "p.md", "p.md", new Map([["attachments/x.png", "attachments/x.png"]]))).toBe(
      "![a](<attachments/x.png>)",
    );
  });

  it("percent-encodes the rewritten path, so a # in a name is not a fragment", () => {
    const links = new Map([["attachments/photo#1.png", "attachments/photo#1.png"]]);
    expect(relinkImages("![p](/attachments/photo%231.png)", "HR/p.md", "HR/p.md", links)).toBe(
      "![p](<../attachments/photo%231.png>)",
    );
  });

  it("relinks reference-style images and follows a renamed archive entry", () => {
    const links = new Map([["attachments/chart:2026.png", "attachments/chart-2026.png"]]);
    const md = "![Chart][c]\n\n[c]: attachments/chart:2026.png \"t\"\n[other]: https://example.com";
    expect(relinkImages(md, "p.md", "HR/p.md", links)).toBe(
      "![Chart][c]\n\n[c]: <../attachments/chart-2026.png> \"t\"\n[other]: https://example.com",
    );
  });
});

describe("pdf text folding", () => {
  it("keeps Windows-1252, folds common symbols, replaces the rest", () => {
    expect(toWinAnsi("Café “quotes” — €5 · naïve")).toBe("Café “quotes” — €5 · naïve");
    expect(toWinAnsi("a → b ☑ ≤ ő")).toBe("a -> b [x] <= o");
    expect(toWinAnsi("שלום 日本")).toBe("???? ??");
    expect(toWinAnsi("bell\u0007")).toBe("bell");
  });
});

describe("images, names, zip", () => {
  it("sniffs PNG, GIF and JPEG sizes; refuses anything else", () => {
    const ihdr = (w: number, h: number) => {
      const c = Buffer.alloc(25);
      c.writeUInt32BE(13, 0);
      c.write("IHDR", 4, "latin1");
      c.writeUInt32BE(w, 8);
      c.writeUInt32BE(h, 12);
      return c;
    };
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0]);
    expect(sniffImage(Buffer.concat([sig, ihdr(640, 480), iend]))).toEqual({ kind: "png", width: 640, height: 480 });
    // png-js keeps the LAST IHDR: a second one must not slip past the size check.
    expect(sniffImage(Buffer.concat([sig, ihdr(1, 1), ihdr(12000, 12000), iend]))).toBeNull();
    expect(sniffImage(Buffer.concat([sig, iend, ihdr(1, 1)]))).toBeNull();
    // An IHDR whose declared length is not 13 (png-js reads 13 regardless).
    const odd = ihdr(1, 1);
    odd.writeUInt32BE(38, 0);
    expect(sniffImage(Buffer.concat([sig, odd, Buffer.alloc(30), iend]))).toBeNull();
    // A length past 2^31 (png-js reads it signed and walks backwards).
    const back = Buffer.from([0x80, 0, 0, 0, 0x7a, 0x7a, 0x5a, 0x7a]);
    expect(sniffImage(Buffer.concat([sig, ihdr(1, 1), back, iend]))).toBeNull();
    // The PDF cap asks pdfkit's own parser: it sees the LAST IHDR.
    expect(pdfImageSize(Buffer.concat([sig, ihdr(1, 1), ihdr(12000, 12000), iend]), "png", { width: 1, height: 1 })).toEqual({
      width: 12000,
      height: 12000,
    });
    const gif = Buffer.from("GIF89a\x10\x00\x20\x00", "latin1");
    expect(sniffImage(gif)).toEqual({ kind: "gif", width: 16, height: 32 });
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x03]);
    expect(sniffImage(jpg)).toEqual({ kind: "jpg", width: 200, height: 100 });
    expect(sniffImage(Buffer.from("<svg/>"))).toBeNull();
    expect(fitWithin(1200, 600, 600, 800)).toEqual({ width: 600, height: 300 });
    expect(fitWithin(10, 10, 600, 800)).toEqual({ width: 10, height: 10 });
  });

  it("file names are safe everywhere and titles are the filename stem", () => {
    expect(pageTitle("HR/Expense reimbursement.md")).toBe("Expense reimbursement");
    expect(safeSegment('a/b:c*?"<>|.')).toBe("a-b-c------");
    expect(safeSegment("CON")).toBe("_CON");
    expect(safeSegment("   ")).toBe("Untitled");
    expect(contentDisposition("Café «x».pdf")).toBe(
      `attachment; filename="Caf_ _x_.pdf"; filename*=UTF-8''Caf%C3%A9%20%C2%ABx%C2%BB.pdf`,
    );
    expect(contentDisposition('a"b.md')).toContain('filename="a_b.md"');
  });

  it("the zip writer round-trips through the import reader, UTF-8 names included", () => {
    const files = [
      { name: "HR/Café.md", data: Buffer.from("# Hi\n".repeat(100)) },
      { name: "attachments/x.png", data: Buffer.from([1, 2, 3]) },
    ];
    const out = readZip(writeZip(files), () => true, { maxEntries: 10, maxTotalBytes: 1e6 });
    expect(out.map((e) => [e.name, e.data.toString("hex")])).toEqual(files.map((f) => [f.name, f.data.toString("hex")]));
  });

  it("an unknown time zone falls back to UTC", () => {
    expect(safeTimeZone("America/New_York")).toBe("America/New_York");
    expect(safeTimeZone("Mars/Base")).toBe("UTC");
    expect(safeTimeZone(undefined)).toBe("UTC");
  });
});
