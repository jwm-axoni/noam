import { describe, expect, it } from "vitest";
import { COVER_PRESETS } from "@noam/contracts/covers";
import {
  COVER_GALLERY,
  checkCoverLink,
  checkCoverUpload,
  coverImageSrc,
  coverUploadPath,
  dragPosition,
  planRemoveCover,
  planSetCover,
  planSetCoverPosition,
  readCover,
  recentCoverImages,
  storedCoverPath,
  textOf,
  type CoverOp,
  type CoverPlan,
} from "../coverModel";

/** Apply sequential ops the way `LiveEditHandle.apply` does. */
function apply(text: string, plan: CoverPlan): string {
  if (!plan.ok) throw new Error(plan.reason);
  return plan.ops.reduce(
    (t: string, op: CoverOp) => t.slice(0, op.index) + op.insert + t.slice(op.index + op.deleteLength),
    text,
  );
}

describe("readCover (the desktop's presentation keys)", () => {
  it("reads a preset cover", () => {
    const c = readCover(textOf("---\ntype: doc\nnoam_cover: preset:sand\n---\nBody"));
    expect(c).toMatchObject({ kind: "preset", value: "preset:sand", y: 50 });
    expect(c?.kind === "preset" && c.preset.label).toBe("Sand");
  });

  it("reads one of the desktop's original presets too", () => {
    expect(readCover(textOf("---\nnoam_cover: preset:linen\n---\n"))?.kind).toBe("preset");
  });

  it("reads an image cover with its position and description", () => {
    const c = readCover(
      textOf("---\nnoam_cover: attachments/cover-ab 12.png\nnoam_cover_y: 30\nnoam_cover_alt: Hills at dawn\n---\n"),
    );
    expect(c).toMatchObject({ kind: "image", path: "attachments/cover-ab 12.png", y: 30, x: 50, alt: "Hills at dawn" });
  });

  it("clamps a position", () => {
    expect(readCover(textOf("---\nnoam_cover: preset:mist\nnoam_cover_y: 140\n---\n"))?.y).toBe(100);
  });

  it("draws nothing for a web URL, another folder, a traversal or an unknown preset", () => {
    for (const v of [
      "https://example.com/a.png",
      "//example.com/a.png",
      "javascript:alert(1)",
      "/attachments/a.png",
      "images/a.png",
      "attachments/../secret.md",
      "attachments/.hidden.png",
      "preset:neon",
      "",
    ]) {
      expect(readCover(textOf(`---\nnoam_cover: "${v}"\n---\n`)), v).toBeNull();
    }
  });

  it("has no cover without frontmatter or with YAML it won't parse", () => {
    expect(readCover(textOf("noam_cover: preset:sand\n"))).toBeNull();
    expect(readCover(textOf("---\nnoam_cover:\n  nested: preset:sand\n---\n"))).toBeNull();
  });
});

describe("planning cover writes", () => {
  it("adds a cover to a page with no frontmatter", () => {
    const out = apply("Hello", planSetCover(textOf("Hello"), "preset:sunrise"));
    expect(out).toBe("---\nnoam_presentation_version: 1\nnoam_cover: \"preset:sunrise\"\n---\nHello");
    expect(readCover(textOf(out))?.value).toBe("preset:sunrise");
  });

  it("adds before the closing fence and leaves every other byte alone", () => {
    const src = "---\ntype: policy\ntags: [a, b]  \nowner: Priya\n---\n\nBody **bold**\n";
    const out = apply(src, planSetCover(textOf(src), "attachments/cover-1.png"));
    expect(out).toBe(
      "---\ntype: policy\ntags: [a, b]  \nowner: Priya\nnoam_presentation_version: 1\nnoam_cover: attachments/cover-1.png\n---\n\nBody **bold**\n",
    );
  });

  it("changing the cover replaces its value and drops the old position and crop source", () => {
    const src =
      "---\nnoam_presentation_version: 1\nnoam_cover: preset:sand\nnoam_cover_source: attachments/raw.png\nnoam_cover_x: 10\nnoam_cover_y: 20\ntype: doc\n---\nx";
    const out = apply(src, planSetCover(textOf(src), "preset:ink"));
    expect(out).toBe("---\nnoam_presentation_version: 1\nnoam_cover: \"preset:ink\"\ntype: doc\n---\nx");
  });

  it("a different cover drops the old picture's description; the same one keeps it", () => {
    const src =
      "---\nnoam_presentation_version: 1\nnoam_cover: attachments/cover-1.png\nnoam_cover_alt: Harbour at dusk\n---\nx";
    const other = apply(src, planSetCover(textOf(src), "preset:sand"));
    expect(other).not.toContain("noam_cover_alt");
    expect(readCover(textOf(other))?.alt).toBeFalsy();
    const same = apply(src, planSetCover(textOf(src), "attachments/cover-1.png"));
    expect(same).toContain("noam_cover_alt: Harbour at dusk");
  });

  it("quotes an image path when YAML needs it, and reads it back", () => {
    const path = "attachments/cover-team offsite #2.png";
    const out = apply("x", planSetCover(textOf("x"), path));
    expect(out).toContain('noam_cover: "attachments/cover-team offsite #2.png"');
    expect(readCover(textOf(out))).toMatchObject({ kind: "image", path });
  });

  it("saves a position, and the default as no property", () => {
    const src = "---\nnoam_presentation_version: 1\nnoam_cover: attachments/cover-1.png\n---\nx";
    const moved = apply(src, planSetCoverPosition(textOf(src), 31.6));
    expect(moved).toBe("---\nnoam_presentation_version: 1\nnoam_cover: attachments/cover-1.png\nnoam_cover_y: 32\n---\nx");
    const again = apply(moved, planSetCoverPosition(textOf(moved), 70));
    expect(readCover(textOf(again))?.y).toBe(70);
    expect(apply(again, planSetCoverPosition(textOf(again), 50))).toBe(src);
  });

  it("removes the cover and what describes it, keeping the icon and other properties", () => {
    const src =
      "---\ntype: doc\nnoam_presentation_version: 1\nnoam_icon: emoji:🌄\nnoam_cover: preset:sky\nnoam_cover_y: 10\nnoam_cover_height: 300\nnoam_cover_alt: Sky\nowner: Ann\n---\nBody";
    expect(apply(src, planRemoveCover(textOf(src)))).toBe(
      "---\ntype: doc\nnoam_presentation_version: 1\nnoam_icon: emoji:🌄\nowner: Ann\n---\nBody",
    );
  });

  it("removing from a page with no cover writes nothing", () => {
    for (const src of ["Body", "---\ntype: doc\n---\nBody"]) {
      const plan = planRemoveCover(textOf(src));
      expect(plan.ok && plan.ops).toEqual([]);
    }
  });

  it("refuses to rewrite YAML it doesn't support", () => {
    const src = "---\nmeta:\n  a: 1\n---\nx";
    expect(planSetCover(textOf(src), "preset:mist")).toEqual({ ok: false, reason: "unsupported_yaml" });
    expect(planSetCoverPosition(textOf(src), 20)).toEqual({ ok: false, reason: "unsupported_yaml" });
    expect(planRemoveCover(textOf(src))).toEqual({ ok: false, reason: "unsupported_yaml" });
  });
});

describe("gallery and helpers", () => {
  it("offers every new catalog preset exactly once, as the picked mockup (8 colors, 6 gradients, 4 patterns)", () => {
    const ids = COVER_GALLERY.flatMap((g) => g.items.map((i) => i.id));
    expect(ids.sort()).toEqual(COVER_PRESETS.filter((p) => !p.legacy).map((p) => p.id).sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(COVER_GALLERY.map((g) => [g.title, g.items.length])).toEqual([
      ["Colors", 8],
      ["Gradients", 6],
      ["Patterns", 4],
    ]);
    // The desktop's original four are still covers a page can hold.
    expect(COVER_PRESETS.filter((p) => p.legacy).map((p) => p.id).sort()).toEqual(["dusk", "graphite", "linen", "moss"]);
  });

  it("every preset id is a stable lowercase word and every background is plain CSS", () => {
    for (const p of COVER_PRESETS) {
      expect(p.id).toMatch(/^[a-z]+$/);
      expect(p.background).not.toMatch(/url\(|expression|[;"<>{}]/i);
    }
  });

  it("converts between stored paths and resolver sources", () => {
    expect(coverImageSrc("attachments/a b#1.png")).toBe("/attachments/a%20b%231.png");
    expect(storedCoverPath("/attachments/a%20b%231.png")).toBe("attachments/a b#1.png");
    expect(storedCoverPath("attachments/x.png")).toBe("attachments/x.png");
    expect(storedCoverPath("/attachments/%E0%A4%A.png")).toBeNull();
    expect(storedCoverPath("https://x.test/attachments/a.png")).toBeNull();
    expect(storedCoverPath("/attachments/../a.png")).toBeNull();
    expect(coverUploadPath("attachments/ab12.png")).toBe("attachments/cover-ab12.png");
  });

  it("lists uploaded covers only, once each, in listing order", () => {
    expect(
      recentCoverImages(
        [
          { relPath: "attachments/cover-1.png" },
          { relPath: "attachments/photo.png" },
          { relPath: "attachments/cover-2.jpg" },
          { relPath: "attachments/cover-1.png" },
          { relPath: null },
          { relPath: "attachments/cover-3.webp" },
        ],
        2,
      ),
    ).toEqual(["attachments/cover-1.png", "attachments/cover-2.jpg"]);
  });

  it("drags the position the way the image moves", () => {
    expect(dragPosition(50, 30, 300)).toBe(40); // dragged down: more of the top shows
    expect(dragPosition(50, -600, 300)).toBe(100);
    expect(dragPosition(50, 40, 0)).toBe(50); // nothing to crop
  });

  it("checks uploads and links in plain words", () => {
    expect(checkCoverUpload({ type: "image/jpeg", size: 10 })).toEqual({ ok: true, ext: "jpg" });
    expect(checkCoverUpload({ type: "image/svg+xml", size: 10 }).ok).toBe(false);
    expect(checkCoverUpload({ type: "image/png", size: 11 * 1024 * 1024 }).ok).toBe(false);
    expect(checkCoverUpload({ type: "image/png", size: 0 }).ok).toBe(false);
    expect(checkCoverLink("https://example.com/x.jpg")).toEqual({ ok: true, url: "https://example.com/x.jpg" });
    expect(checkCoverLink("ftp://x/y").ok).toBe(false);
    expect(checkCoverLink("  ").ok).toBe(false);
  });
});
