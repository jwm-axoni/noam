import { describe, expect, it } from "vitest";
import { decideMarkdownLink, externalLinkUrl, noteTitles, resolveWikilink } from "../links";
import { authFailedState, tokenFailureState } from "../noteLoad";
import type { WebTreeNote } from "../tree";

const note = (docId: string, path: string): WebTreeNote => ({
  kind: "note",
  docId,
  path,
  label: path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, ""),
});

const notes = [
  note("n-welcome", "Welcome.md"),
  note("n-release", "Engineering/Release process.md"),
  note("n-oncall", "Engineering/Ops/On-call guide.md"),
  note("n-other-welcome", "Archive/Welcome.md"),
];

describe("externalLinkUrl", () => {
  it("lets http, https and mailto out", () => {
    expect(externalLinkUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(externalLinkUrl("http://example.com")).toBe("http://example.com/");
    expect(externalLinkUrl("HTTPS://example.com")).toBe("https://example.com/");
    expect(externalLinkUrl("mailto:someone@example.com")).toBe("mailto:someone@example.com");
  });

  it("refuses every other scheme, including disguised script URLs", () => {
    for (const href of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "vbscript:msgbox",
      "ftp://example.com",
      "//example.com",
      "Welcome.md",
      "https://",
      "",
    ]) {
      expect(externalLinkUrl(href), href).toBeNull();
    }
  });
});

describe("resolveWikilink", () => {
  it("resolves by full path first, then by basename, case-insensitively", () => {
    expect(resolveWikilink(notes, "Engineering/Release process")?.docId).toBe("n-release");
    expect(resolveWikilink(notes, "release PROCESS")?.docId).toBe("n-release");
    expect(resolveWikilink(notes, "On-call guide.md")?.docId).toBe("n-oncall");
    // A full path wins over a basename that matches elsewhere.
    expect(resolveWikilink(notes, "Archive/Welcome")?.docId).toBe("n-other-welcome");
    expect(resolveWikilink(notes, "Welcome")?.docId).toBe("n-welcome");
  });

  it("ignores an alias and a heading", () => {
    expect(resolveWikilink(notes, "Release process|the release")?.docId).toBe("n-release");
    expect(resolveWikilink(notes, "Release process#Steps")?.docId).toBe("n-release");
  });

  it("returns null for a dangling or empty target", () => {
    expect(resolveWikilink(notes, "No such note")).toBeNull();
    expect(resolveWikilink(notes, "  ")).toBeNull();
    expect(resolveWikilink(notes, "#Heading")).toBeNull();
  });
});

describe("decideMarkdownLink", () => {
  it("opens http(s) and mailto externally", () => {
    expect(decideMarkdownLink(notes, "Welcome.md", "https://example.com")).toEqual({
      kind: "external",
      url: "https://example.com/",
    });
    expect(decideMarkdownLink(notes, "Welcome.md", "mailto:a@example.com")).toEqual({
      kind: "external",
      url: "mailto:a@example.com",
    });
  });

  it("ignores script and other non-web schemes", () => {
    for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "//evil.example"]) {
      expect(decideMarkdownLink(notes, "Welcome.md", href), href).toEqual({ kind: "ignored" });
    }
  });

  it("resolves relative and root-relative note paths against the open note", () => {
    expect(decideMarkdownLink(notes, "Engineering/Release process.md", "Ops/On-call%20guide.md")).toEqual({
      kind: "note",
      docId: "n-oncall",
    });
    expect(decideMarkdownLink(notes, "Engineering/Ops/On-call guide.md", "../Release%20process.md#steps")).toEqual({
      kind: "note",
      docId: "n-release",
    });
    expect(decideMarkdownLink(notes, "Engineering/Release process.md", "/Welcome.md")).toEqual({
      kind: "note",
      docId: "n-welcome",
    });
    // Without `.md`, the note of that name.
    expect(decideMarkdownLink(notes, "Welcome.md", "Engineering/Release%20process")).toEqual({
      kind: "note",
      docId: "n-release",
    });
  });

  it("ignores a path outside the vault or naming no loaded note", () => {
    expect(decideMarkdownLink(notes, "Welcome.md", "../../Welcome.md")).toEqual({ kind: "ignored" });
    expect(decideMarkdownLink(notes, "Welcome.md", "attachments/diagram.png")).toEqual({ kind: "ignored" });
  });
});

describe("noteTitles", () => {
  it("lists every tree note as an editor title", () => {
    expect(noteTitles(notes.slice(0, 1))).toEqual([{ id: "n-welcome", path: "Welcome.md", title: "Welcome" }]);
  });
});

describe("note load state", () => {
  it("reads a sync-token failure: 403/404 is no access, anything else a connection error", () => {
    expect(tokenFailureState({ status: 403 })).toBe("no-access");
    expect(tokenFailureState({ status: 404 })).toBe("no-access");
    expect(tokenFailureState({ status: 500 })).toBe("error");
    expect(tokenFailureState(new TypeError("Failed to fetch"))).toBe("error");
    expect(tokenFailureState(null)).toBe("error");
  });

  it("keeps a connection error when the server then refuses the empty token", () => {
    expect(authFailedState("error")).toBe("error");
    expect(authFailedState("no-access")).toBe("no-access");
    // A real token refused by the server is a genuine access refusal.
    expect(authFailedState(null)).toBe("no-access");
  });
});
