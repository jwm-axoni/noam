import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import {
  DEFAULT_CHOICE,
  downloadLabel,
  exportError,
  exportPath,
  filenameFrom,
  folderLabel,
  parentFolder,
} from "../exportModel";
import type { WebTreeNode } from "../tree";

const tree: WebTreeNode[] = [
  {
    kind: "folder",
    id: "f-hr",
    path: "HR",
    label: "HR",
    children: [
      { kind: "folder", id: "f-ben", path: "HR/Benefits", label: "Benefits", children: [] },
      { kind: "folder", id: null, path: "HR/Implied", label: "Implied", children: [] },
    ],
  },
];

describe("export window model", () => {
  it("defaults to Word, this page, images and stamp on", () => {
    expect(DEFAULT_CHOICE).toEqual({ format: "docx", scope: "page", images: true, stamp: true });
  });

  it("finds the note's own folder, case-insensitively, and only one the registry named", () => {
    expect(parentFolder(tree, "HR/Leave.md")?.id).toBe("f-hr");
    expect(parentFolder(tree, "hr/benefits/Dental.md")?.id).toBe("f-ben");
    expect(parentFolder(tree, "HR/Implied/x.md")).toBeNull();
    expect(parentFolder(tree, "Root.md")).toBeNull();
  });

  it("builds page and folder paths with every choice spelled out", () => {
    const t = { docId: "d 1", vaultId: "v1", folderId: "f-hr" };
    expect(exportPath(DEFAULT_CHOICE, t, "America/New_York")).toBe(
      "/api/notes/d%201/export?format=docx&images=1&stamp=1&tz=America%2FNew_York",
    );
    expect(exportPath({ format: "md", scope: "folder", images: false, stamp: true }, t, "UTC")).toBe(
      "/api/vaults/v1/export?format=md&images=0&stamp=1&tz=UTC&folderId=f-hr",
    );
    // Folder scope with no folder falls back to the page.
    expect(exportPath({ ...DEFAULT_CHOICE, scope: "folder" }, { ...t, folderId: null }, "UTC")).toContain("/api/notes/");
  });

  it("labels say what file comes down", () => {
    expect(downloadLabel(DEFAULT_CHOICE)).toBe("Download .docx");
    expect(downloadLabel({ ...DEFAULT_CHOICE, format: "pdf" })).toBe("Download .pdf");
    expect(downloadLabel({ ...DEFAULT_CHOICE, format: "md", images: false })).toBe("Download .md");
    expect(downloadLabel({ ...DEFAULT_CHOICE, format: "md" })).toBe("Download");
    expect(downloadLabel({ ...DEFAULT_CHOICE, scope: "folder" })).toBe("Download .zip");
    expect(folderLabel("HR", null)).toBe("Whole HR folder (zip)");
    expect(folderLabel("HR", 1)).toBe("Whole HR folder (zip, 1 page)");
    expect(folderLabel("HR", 5)).toBe("Whole HR folder (zip, 5 pages)");
  });

  it("reads the filename the server chose, UTF-8 first", () => {
    expect(filenameFrom(`attachment; filename="Caf_.pdf"; filename*=UTF-8''Caf%C3%A9.pdf`, "x")).toBe("Café.pdf");
    expect(filenameFrom(`attachment; filename="Plain.md"`, "x")).toBe("Plain.md");
    expect(filenameFrom(null, "fallback.docx")).toBe("fallback.docx");
  });

  it("refusals read in plain words", () => {
    const err = (status: number, body: object) => new ApiError(status, JSON.stringify(body));
    expect(exportError(err(403, { error: "egress_blocked", reason: "managed_space_no_export" }))).toMatch(/managed space/);
    expect(exportError(err(413, { code: "export_too_large" }))).toMatch(/500 pages/);
    expect(exportError(err(409, { code: "content_not_on_server" }))).toMatch(/syncing/);
    expect(exportError(err(422, { code: "export_too_complex" }))).toMatch(/too large or complex/);
    expect(exportError(err(422, { code: "export_failed" }))).toMatch(/Try Markdown/);
    expect(exportError(err(403, { error: "nope" }))).toMatch(/don't have access/);
    expect(exportError(new Error("boom"))).toBe("Export failed. Try again.");
  });
});
