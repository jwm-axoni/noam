import { describe, expect, it } from "vitest";
import {
  breadcrumbFor,
  createUntitledNote,
  isSearchShortcut,
  matchNotes,
  searchShortcutLabel,
  untitledPath,
  vaultMonogram,
} from "../shell";
import type { WebTreeNote } from "../tree";

const note = (path: string, label = path.replace(/^.*\//, "").replace(/\.md$/, "")): WebTreeNote => ({
  kind: "note",
  docId: path,
  path,
  label,
});

describe("breadcrumbFor", () => {
  it("lists the folders above the note, then its name", () => {
    expect(breadcrumbFor("Projects/Alpha.md", "Alpha")).toEqual({ folders: ["Projects"], name: "Alpha" });
    expect(breadcrumbFor("A/B/C.md", "C")).toEqual({ folders: ["A", "B"], name: "C" });
  });
  it("has no folders for a note at the root", () => {
    expect(breadcrumbFor("Welcome.md", "Welcome")).toEqual({ folders: [], name: "Welcome" });
  });
});

describe("vaultMonogram", () => {
  it("takes the first letter or digit, upper-cased", () => {
    expect(vaultMonogram("delivery")).toBe("D");
    expect(vaultMonogram("  _2026 plans")).toBe("2");
    expect(vaultMonogram("équipe")).toBe("É");
  });
  it("falls back to a dot for a name with no letters", () => {
    expect(vaultMonogram("—")).toBe("·");
    expect(vaultMonogram("")).toBe("·");
  });
});

describe("untitledPath", () => {
  it("starts at Untitled.md and counts up past taken names, case-insensitively", () => {
    expect(untitledPath([])).toBe("Untitled.md");
    expect(untitledPath(["untitled.md"])).toBe("Untitled 2.md");
    expect(untitledPath(["Untitled.md", "Untitled 2.md", "Projects/Untitled 3.md"])).toBe("Untitled 3.md");
  });
});

describe("matchNotes", () => {
  const notes = [
    note("Projects/Alpha.md"),
    note("Projects/Beta.md"),
    note("Updates/Weekly update.md"),
    note("Meeting notes/2026-11-24 Planning.md"),
    note("Welcome.md"),
  ];
  it("lists the first notes in tree order for an empty query", () => {
    expect(matchNotes(notes, "  ", 2).map((n) => n.label)).toEqual(["Alpha", "Beta"]);
  });
  it("ranks a name prefix, then a name match, then a path match", () => {
    expect(matchNotes(notes, "we").map((n) => n.label)).toEqual(["Weekly update", "Welcome"]);
    expect(matchNotes(notes, "update").map((n) => n.label)).toEqual(["Weekly update"]);
    expect(matchNotes(notes, "projects").map((n) => n.label)).toEqual(["Alpha", "Beta"]);
  });
  it("needs every word somewhere in the name or path", () => {
    expect(matchNotes(notes, "meeting plan").map((n) => n.label)).toEqual(["2026-11-24 Planning"]);
    expect(matchNotes(notes, "alpha beta")).toEqual([]);
  });
});

describe("search shortcut", () => {
  it("names the platform's modifier", () => {
    expect(searchShortcutLabel("MacIntel")).toBe("⌘K");
    expect(searchShortcutLabel("Linux x86_64")).toBe("Ctrl K");
  });
  it("is Ctrl/⌘ + K without other modifiers", () => {
    const base = { key: "k", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    expect(isSearchShortcut(base)).toBe(true);
    expect(isSearchShortcut({ ...base, ctrlKey: false, metaKey: true, key: "K" })).toBe(true);
    expect(isSearchShortcut({ ...base, shiftKey: true })).toBe(false);
    expect(isSearchShortcut({ ...base, ctrlKey: false })).toBe(false);
  });
});

describe("createUntitledNote", () => {
  it("keeps the first name when the server creates our id", async () => {
    const calls: string[] = [];
    let n = 0;
    const id = await createUntitledNote(
      async (relPath, docId) => (calls.push(relPath), { docId }),
      [],
      () => `id-${++n}`,
    );
    expect(id).toBe("id-1");
    expect(calls).toEqual(["Untitled.md"]);
  });

  it("moves on to the next name when the server adopts someone else's note at that path", async () => {
    const calls: string[] = [];
    let n = 0;
    const id = await createUntitledNote(
      async (relPath, docId) => {
        calls.push(relPath);
        // Another client created Untitled.md after this tab loaded its tree.
        return relPath === "Untitled.md" ? { docId: "someone-elses-note" } : { docId };
      },
      [],
      () => `id-${++n}`,
    );
    expect(id).toBe("id-2");
    expect(calls).toEqual(["Untitled.md", "Untitled 2.md"]);
  });

  it("gives up instead of opening an adopted note", async () => {
    await expect(
      createUntitledNote(async () => ({ docId: "taken" }), [], () => "mine", 3),
    ).rejects.toThrow(/taken/);
  });
});
