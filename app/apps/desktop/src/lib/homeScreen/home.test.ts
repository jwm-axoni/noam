import { describe, expect, it } from "vitest";
import type { RecentNote } from "../ipc";
import type { VaultPeer } from "../presence/roster";
import {
  folderOf,
  liveNotes,
  namesPhrase,
  recentRows,
  relativeTime,
  shortcutHint,
} from "./home";

// 2026-10-04 15:00 local time.
const NOW = new Date(2026, 9, 4, 15, 0, 0).getTime();
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const ago = (s: number) => Math.floor(NOW / 1000) - s;

describe("relativeTime", () => {
  it("is empty for the index's unknown mtime", () => {
    expect(relativeTime(0, NOW)).toBe("");
  });
  it("reads relative within today", () => {
    expect(relativeTime(ago(10), NOW)).toBe("just now");
    expect(relativeTime(ago(5 * 60), NOW)).toBe("5 min ago");
    expect(relativeTime(ago(2 * 3600), NOW)).toBe("2h ago");
  });
  it("says yesterday, then the weekday, then a date", () => {
    expect(relativeTime(sec(new Date(2026, 9, 3, 23, 0)), NOW)).toBe("yesterday");
    expect(relativeTime(sec(new Date(2026, 9, 1, 9, 0)), NOW, "en-US")).toBe("Thursday");
    expect(relativeTime(sec(new Date(2026, 8, 20, 9, 0)), NOW, "en-US")).toBe("Sep 20");
    expect(relativeTime(sec(new Date(2025, 8, 28, 9, 0)), NOW, "en-US")).toBe("Sep 28, 2025");
  });
  it("finds yesterday by calendar day across a DST change", () => {
    // US spring-forward is 2026-03-08: that day is 23h long, so "midnight minus
    // 24h" would land at 23:00 on the 7th and call a note from then yesterday.
    const now = new Date(2026, 2, 9, 12, 0).getTime();
    expect(relativeTime(sec(new Date(2026, 2, 8, 0, 30)), now)).toBe("yesterday");
    expect(relativeTime(sec(new Date(2026, 2, 7, 23, 30)), now, "en-US")).toBe("Saturday");
  });

  it("never goes negative for a clock-skewed future mtime", () => {
    expect(relativeTime(ago(-30), NOW)).toBe("just now");
  });
});

describe("folderOf", () => {
  it("returns the parent path, or empty at the root", () => {
    expect(folderOf("Product/Launch plan.md")).toBe("Product");
    expect(folderOf("a/b/c.md")).toBe("a/b");
    expect(folderOf("Inbox.md")).toBe("");
  });
});

describe("recentRows", () => {
  const note = (path: string, mtime: number, kind: string | null = null): RecentNote => ({
    id: path,
    path,
    title: "ignored: the UI shows the filename",
    mtime,
    kind,
  });

  it("labels by filename, drops folder companions and caps the list", () => {
    const rows = recentRows(
      [
        note("Product/Launch plan.md", ago(300)),
        note("Product/_noam-folder.md", ago(400), "folder-presentation"),
        note("Release notes.md", ago(7200)),
        note("Old.md", ago(9000)),
      ],
      NOW,
      2,
    );
    expect(rows).toEqual([
      { path: "Product/Launch plan.md", label: "Launch plan", folder: "Product", when: "5 min ago" },
      { path: "Release notes.md", label: "Release notes", folder: "", when: "2h ago" },
    ]);
  });
});

describe("liveNotes", () => {
  const peer = (over: Partial<VaultPeer>): VaultPeer => ({
    userId: "u",
    docId: null,
    name: "X",
    color: "#2981fb",
    status: "online",
    lastSeenAt: 0,
    stale: false,
    ...over,
  });
  const docIdByPath = { "Product/Launch plan.md": "doc-plan", "Notes.md": "doc-notes" };

  it("resolves server doc ids to paths and groups peers per note", () => {
    const out = liveNotes(
      [
        peer({ userId: "a", name: "Maya", docId: "doc-plan" }),
        peer({ userId: "b", name: "Sam", docId: "doc-plan" }),
        peer({ userId: "c", name: "Lee", docId: "doc-notes" }),
      ],
      docIdByPath,
    );
    expect(out).toEqual([
      { path: "Product/Launch plan.md", label: "Launch plan", names: ["Maya", "Sam"] },
      { path: "Notes.md", label: "Notes", names: ["Lee"] },
    ]);
  });

  it("skips stale peers, peers with no note, and docs this device has not mapped", () => {
    const out = liveNotes(
      [
        peer({ userId: "a", name: "Maya", docId: "doc-plan", stale: true }),
        peer({ userId: "b", name: "Sam", docId: null }),
        peer({ userId: "c", name: "Lee", docId: "doc-unknown" }),
      ],
      docIdByPath,
    );
    expect(out).toEqual([]);
  });

  it("keeps two teammates who share a display name apart", () => {
    const out = liveNotes(
      [
        peer({ userId: "a", name: "Sam", docId: "doc-plan" }),
        peer({ userId: "b", name: "Sam", docId: "doc-plan" }),
      ],
      docIdByPath,
    );
    expect(out[0].names).toEqual(["Sam", "Sam"]);
  });

  it("counts a person once even with two devices in the same note", () => {
    const out = liveNotes(
      [
        peer({ userId: "a", name: "Maya", docId: "doc-plan" }),
        peer({ userId: "a", name: "Maya", docId: "doc-plan" }),
      ],
      docIdByPath,
    );
    expect(out[0].names).toEqual(["Maya"]);
  });
});

describe("namesPhrase", () => {
  it("joins names naturally", () => {
    expect(namesPhrase(["Maya"])).toBe("Maya");
    expect(namesPhrase(["Maya", "Sam"])).toBe("Maya and Sam");
    expect(namesPhrase(["Maya", "Sam", "Lee"])).toBe("Maya, Sam and 1 other");
    expect(namesPhrase(["Maya", "Sam", "Lee", "Kai"])).toBe("Maya, Sam and 2 others");
  });
});

describe("shortcutHint", () => {
  it("spells the modifier per platform", () => {
    expect(shortcutHint("N", true)).toBe("⌘N");
    expect(shortcutHint("P", true, true)).toBe("⇧⌘P");
    expect(shortcutHint("N", false)).toBe("Ctrl+N");
    expect(shortcutHint("P", false, true)).toBe("Ctrl+Shift+P");
  });
});
