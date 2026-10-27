import { describe, expect, it } from "vitest";
import { GitHubClient } from "../client";

describe("GitHubClient", () => {
  it("lists GitHub's links and submodules too, so sync can keep clear of them", async () => {
    const tree = [
      { path: "a.md", type: "blob", mode: "100644", sha: "1", size: 3 },
      { path: "run.sh", type: "blob", mode: "100755", sha: "2", size: 4 },
      { path: "link.md", type: "blob", mode: "120000", sha: "3", size: 5 },
      { path: "lib", type: "commit", mode: "160000", sha: "4" },
      { path: "docs", type: "tree", mode: "040000", sha: "5" },
    ];
    const fetchImpl = (async () => new Response(JSON.stringify({ tree, truncated: false }))) as typeof fetch;
    const files = await new GitHubClient("token", fetchImpl).tree("me", "notes", "t1");
    expect(files.map((f) => [f.path, f.mode])).toEqual([
      ["a.md", "100644"],
      ["run.sh", "100755"],
      ["link.md", "120000"],
      ["lib", "160000"],
    ]);
  });
});
