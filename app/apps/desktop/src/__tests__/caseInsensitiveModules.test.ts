// macOS disks ignore letter case, Linux disks don't. Two modules whose paths
// differ only in case (or only in case and extension, like `sidebarRail.ts`
// next to `SidebarRail.tsx`) are two files here and in CI, but on a Mac
// `import "./SidebarRail"` silently resolves to the `.ts` one and the Mac
// build fails with missing exports. This keeps that from landing again.

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
// Only what an import may name without its extension; a stylesheet import
// always spells its extension, so `Editor.tsx` beside `editor.css` is fine.
const MODULE_EXT = /\.(d\.ts|tsx?|jsx?|mjs|cjs)$/;

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(relative(SRC, path));
  }
}

export function caseCollisions(paths: string[]): string[][] {
  const byKey = new Map<string, Set<string>>();
  for (const path of paths) {
    const stem = path.replace(MODULE_EXT, "");
    const key = stem.toLowerCase();
    const seen = byKey.get(key) ?? new Set<string>();
    seen.add(path);
    byKey.set(key, seen);
  }
  return [...byKey.values()]
    .filter((group) => new Set([...group].map((p) => p.replace(MODULE_EXT, ""))).size > 1)
    .map((group) => [...group].sort());
}

describe("module paths on a case-insensitive disk", () => {
  it("flags two modules that differ only in case", () => {
    expect(caseCollisions(["web/sidebarRail.ts", "web/SidebarRail.tsx", "web/Other.tsx"])).toEqual([
      ["web/SidebarRail.tsx", "web/sidebarRail.ts"],
    ]);
  });

  it("allows a module with a test or a differently cased stylesheet beside it", () => {
    expect(caseCollisions(["web/Foo.tsx", "web/foo.css", "web/foo.test.ts"])).toEqual([]);
  });

  it("finds none under src/", () => {
    const paths: string[] = [];
    walk(SRC, paths);
    expect(caseCollisions(paths)).toEqual([]);
  });
});
