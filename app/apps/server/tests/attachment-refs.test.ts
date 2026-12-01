import { describe, expect, it } from "vitest";
import { referencedVaultPaths } from "../src/permissions/attachment-refs.js";

/**
 * `permissions/attachment-refs.ts referencedVaultPaths` is the one reader of
 * which files a note's text names, for every attachment gate. Pure, so these
 * pin its reading without a database.
 */

const refs = (text: string, dir = "") => [...referencedVaultPaths(text, dir)].sort();

describe("referencedVaultPaths", () => {
  it("a decoded escape names the decoded file only", () => {
    expect(refs("![](attachments/chart%20final.png)")).toEqual(["attachments/chart final.png"]);
    expect(refs("![](attachments/chart%2520final.png)")).toEqual(["attachments/chart%20final.png"]);
  });

  it("a % that is no escape, or a refused character, keeps the literal spelling", () => {
    expect(refs("![](attachments/50%_off.png)")).toEqual(["attachments/50%_off.png"]);
    expect(refs("![](attachments/a\\%b.png)")).toContain("attachments/a\\%b.png");
  });

  it("backslash escapes are undone, page-relative", () => {
    expect(refs("![](./chart\\(1\\).png)", "KB/Office")).toContain("KB/Office/chart(1).png");
  });

  it("frontmatter values are read with the renderer's scalar rule", () => {
    const quoted = refs('---\nnoam_cover: "attachments/banner.png" # office banner\n---\n');
    const plain = refs("---\nnoam_cover: attachments/banner.png # chosen cover\n---\n");
    expect(quoted).toContain("attachments/banner.png");
    expect(plain).toContain("attachments/banner.png");
    expect(refs('---\nnoam_icon: "asset:attachments/icon.png"\n---\n')).toContain("attachments/icon.png");
    expect(refs("---\nnoam_cover: preset:sky\n---\n")).toEqual([]);
  });

  it("each form names only its whole destination", () => {
    expect(refs("![](</attachments/cover.png(1).png>)")).toEqual(["attachments/cover.png(1).png"]);
    expect(refs("![[attachments/cover.png(2).png|400]]")).toEqual(["attachments/cover.png(2).png"]);
    expect(refs("[[a [[maps/site.png]]", "KB")).toEqual(["KB/maps/site.png", "maps/site.png"]);
  });

  it.each([
    ["unterminated ](", "](".repeat(50_000)],
    ["unterminated ](<", "](<".repeat(50_000)],
    ["unterminated [[", "[[".repeat(50_000)],
    ["]( inside one long destination", "x" + "](a".repeat(50_000)],
  ])("stays linear on %s", (_name, text) => {
    const start = performance.now();
    referencedVaultPaths(text, "KB");
    expect(performance.now() - start).toBeLessThan(250);
  });
});
