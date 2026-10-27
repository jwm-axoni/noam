/**
 * Which repo paths GitHub sync manages: the TS twin of Rust's
 * `github.rs is_syncable_rel` (and through it `vault.rs is_ignored_name` +
 * `is_allowed_file`). Change one, change both — a path the planner thinks is
 * syncable but Rust refuses to write fails the file every pass.
 *
 * Everything else in the repo (README without an extension, `.github/`,
 * `.obsidian/`, `.gitignore`, build dirs) is invisible to sync: never pulled,
 * never deleted, carried along untouched by every commit's base tree.
 */
import { FILE_TYPES } from "../preview";

const DENIED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "vendor",
  "__pycache__",
  "venv",
]);

const EXTENSIONS = new Set(FILE_TYPES.flatMap((t) => t.extensions.map((e) => e.toLowerCase())));

export function isSyncablePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  const segs = path.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg.startsWith(".") || DENIED_DIRS.has(seg)) return false;
  }
  const name = segs[segs.length - 1];
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return false;
  return EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
