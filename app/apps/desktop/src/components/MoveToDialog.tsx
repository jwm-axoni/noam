import { useEffect, useState } from "react";
import * as ipc from "../lib/ipc";
import type { TreeNode } from "../lib/ipc";
import { useStore } from "../store";

/**
 * "Move to…": pick a destination folder from a list. The desktop moves things
 * by dragging rows; a phone has no drag, so this is its way to move a note or
 * folder. The sidebar loads folders lazily, so the list comes from a full
 * `listTree` walk rather than from what happens to be expanded.
 */
export function MoveToDialog({
  path,
  isDir,
  onPick,
  onCancel,
}: {
  path: string;
  isDir: boolean;
  onPick: (destDir: string) => void;
  onCancel: () => void;
}) {
  const [folders, setFolders] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

  useEffect(() => {
    let alive = true;
    ipc
      .listTree(useStore.getState().vault?.epoch)
      .then((root) => {
        if (alive) setFolders(moveTargets(root, path, isDir));
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [path, isDir]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="modal move-to-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Move ${name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="move-to-title">Move “{name}” to…</h2>
        {error ? (
          <p className="move-to-note" role="alert">
            Couldn't list folders: {error}
          </p>
        ) : folders == null ? (
          <p className="move-to-note">Loading folders…</p>
        ) : (
          <ul className="move-to-list">
            {["", ...folders].map((dir) => (
              <li key={dir || "(root)"}>
                <button
                  type="button"
                  className="move-to-row"
                  disabled={dir === parent}
                  onClick={() => onPick(dir)}
                >
                  <span className="move-to-name" style={{ paddingLeft: depth(dir) * 14 }}>
                    {dir === "" ? "Workspace root" : dir.slice(dir.lastIndexOf("/") + 1)}
                  </span>
                  {dir === parent && <span className="move-to-here">Current</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="move-to-actions">
          <button type="button" className="secondary" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function depth(dir: string): number {
  return dir === "" ? 0 : dir.split("/").length;
}

/** Every folder `path` could move into: not itself, and not inside itself. */
export function moveTargets(root: TreeNode, path: string, isDir: boolean): string[] {
  const out: string[] = [];
  const walk = (nodes: TreeNode[] | undefined) => {
    for (const n of nodes ?? []) {
      if (!n.isDir) continue;
      if (isDir && (n.path === path || n.path.startsWith(path + "/"))) continue;
      out.push(n.path);
      walk(n.children);
    }
  };
  walk(root.children);
  return out;
}
