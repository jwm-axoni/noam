import { describe, expect, it } from "vitest";
import { assetLoadable, fileCardFor, formatBytes } from "./fileCard";
import { noteEmbedResolves } from "./wikilinks";

describe("file card decision", () => {
  it("cards a line that is only a link to an attachment", () => {
    expect(fileCardFor("[Sample pricing sheet](/attachments/ab12.pdf)")).toEqual({
      from: 0,
      to: 45,
      label: "Sample pricing sheet",
      src: "/attachments/ab12.pdf",
      type: "PDF",
    });
    expect(fileCardFor("[Plan](attachments/plan.docx) ^plan")?.type).toBe("DOCX");
    expect(fileCardFor("[](/attachments/q4%20numbers.xlsx)")?.label).toBe("q4 numbers.xlsx");
  });

  it("survives a malformed percent-encoding: the raw name, never a URIError", () => {
    const card = fileCardFor("[](/attachments/%E0%A4%A.pdf)");
    expect(card?.label).toBe("%E0%A4%A.pdf");
    expect(card?.type).toBe("PDF");
  });

  it("never cards a link inside prose, a note link, a web link or an anchor", () => {
    expect(fileCardFor("See [the sheet](/attachments/ab12.pdf) first.")).toBeNull();
    expect(fileCardFor("[Other note](Other%20note.md)")).toBeNull();
    expect(fileCardFor("[Site](https://example.com/sheet.pdf)")).toBeNull();
    expect(fileCardFor("[Top](#top)")).toBeNull();
    expect(fileCardFor("[No ext](/attachments/blob)")).toBeNull();
    expect(fileCardFor("[Row](attachments/Sample%20data.json#row-2)")).toBeNull();
  });

  it("renders only what this viewer can load", () => {
    expect(assetLoadable("/api/blobs/abc")).toBe(true);
    expect(assetLoadable("asset://localhost/x.pdf")).toBe(true);
    expect(assetLoadable("data:,")).toBe(false); // the web's "you may not read this"
    expect(assetLoadable("")).toBe(false); // still loading
  });

  it("formats sizes", () => {
    expect(formatBytes(19_456)).toBe("19 KB");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

describe("restricted note embeds", () => {
  const titles = [{ id: "1", path: "SOPs/Handoff to Delivery.md", title: "Handoff to Delivery" }];
  it("resolves by path, basename or title, case-insensitively", () => {
    expect(noteEmbedResolves(titles, "SOPs/Handoff to Delivery")).toBe(true);
    expect(noteEmbedResolves(titles, "handoff to delivery")).toBe(true);
  });
  it("answers the same for a note the viewer cannot read and one that does not exist", () => {
    expect(noteEmbedResolves(titles, "Restricted note")).toBe(false);
    expect(noteEmbedResolves([], "Handoff to Delivery")).toBe(false);
  });
});
