// Which id a bridge's write asks Rust's index to hold for the file
// (`write_note`'s "note identity changed" guard).

import { describe, expect, it } from "vitest";
import { diskDocumentId } from "../adapter";

describe("diskDocumentId", () => {
  it("borrows the index's id for a server doc the registry maps to this path", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "A.md", indexId: "local-1" })).toBe("local-1");
  });

  it("keeps the doc's own id when the registry maps it elsewhere, so Rust still refuses", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "B.md", indexId: "local-1" })).toBe("server-1");
  });

  it("keeps the doc's own id for a bridge the registry does not map (the classic editor's)", () => {
    expect(diskDocumentId({ docId: "local-1", path: "A.md", mappedPath: null, indexId: "local-1" })).toBe("local-1");
  });

  it("keeps the doc's own id when the file is not indexed", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "A.md", indexId: null })).toBe("server-1");
  });
});
