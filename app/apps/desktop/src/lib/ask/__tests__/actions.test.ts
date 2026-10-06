import { describe, expect, it, vi } from "vitest";
import { ActionRefusedError, applyAction, applyAnchoredEdit, describeAction, parseActionInput, safeRelPath, type ActionHost } from "../actions";

function host(over: Partial<ActionHost> = {}): ActionHost {
  return {
    createNote: vi.fn(async (folder: string, name: string) => `${folder ? `${folder}/` : ""}${name}.md`),
    writeNote: vi.fn(async () => {}),
    createFolder: vi.fn(async (parent: string, name: string) => `${parent ? `${parent}/` : ""}${name}`),
    move: vi.fn(async () => true),
    read: vi.fn(async () => "One two three."),
    sha256: vi.fn(async (t: string) => `h:${t}`),
    writeIfUnchanged: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
    ...over,
  };
}

describe("parseActionInput", () => {
  it("keeps paths inside the vault", () => {
    expect(safeRelPath("Projects/Launch.md")).toBe("Projects/Launch.md");
    expect(safeRelPath("/Projects/")).toBe("Projects");
    for (const bad of ["../x.md", "a/../b.md", ".context/config.json", "C:/x.md", "a\\b.md", ""]) expect(safeRelPath(bad)).toBeNull();
    expect(safeRelPath("", true)).toBe("");
  });

  it("validates each kind and refuses rather than coerces", () => {
    expect(parseActionInput("create_note", { title: "t", folder: "", name: "Plan.md", content: "# Plan" })).toMatchObject({ name: "Plan" });
    expect(parseActionInput("create_note", { title: "t", folder: "", name: "a/b", content: "" })).toBeNull();
    expect(parseActionInput("move_path", { title: "t", from: "a.md", to: "a.md" })).toBeNull();
    expect(parseActionInput("edit_note", { title: "t", path: "pic.png", anchor: "a", replacement: "b", mode: "replace" })).toBeNull();
    expect(parseActionInput("delete_note", { title: "t" })).toBeNull();
  });

  it("describes a rename and a move differently", () => {
    expect(describeAction({ kind: "move_path", title: "t", from: "A/x.md", to: "A/y.md" }).verb).toBe("Rename");
    expect(describeAction({ kind: "move_path", title: "t", from: "A/x.md", to: "B/x.md" }).verb).toBe("Move");
  });
});

describe("applyAction", () => {
  it("creates a note and writes its content", async () => {
    const h = host();
    expect(await applyAction(h, { kind: "create_note", title: "t", folder: "Notes", name: "Plan", content: "# Plan" })).toBeNull();
    expect(h.writeNote).toHaveBeenCalledWith("Notes/Plan.md", "# Plan");
    expect(h.refresh).toHaveBeenCalled();
  });

  it("edits a closed note only while it is unchanged", async () => {
    const h = host();
    const edit = { kind: "edit_note" as const, title: "t", path: "n.md", anchor: "two", replacement: "2", mode: "replace" as const };
    expect(await applyAction(h, edit)).toBeNull();
    expect(h.writeIfUnchanged).toHaveBeenCalledWith("n.md", "h:One two three.", "One 2 three.");
    expect(await applyAction(host({ writeIfUnchanged: vi.fn(async () => false) }), edit)).toMatch(/changed in the meantime/);
    expect(await applyAction(h, { ...edit, anchor: "four" })).toMatch(/isn't in that note/);
  });

  it("says why it failed in plain words", async () => {
    expect(await applyAction(host({ createFolder: vi.fn(async () => { throw new Error("already exists"); }) }), { kind: "create_folder", title: "t", parent: "", name: "M" })).toMatch(/already exists/);
    expect(await applyAction(host({ createFolder: vi.fn(async () => { throw new ActionRefusedError("Root is frozen."); }) }), { kind: "create_folder", title: "t", parent: "", name: "M" })).toBe("Root is frozen.");
    expect(await applyAction(host({ move: vi.fn(async () => false) }), { kind: "move_path", title: "t", from: "a.md", to: "b.md" })).toMatch(/didn't go through/);
  });

  it("anchored edits need exactly one match", () => {
    expect(applyAnchoredEdit("a b a", { anchor: "a", replacement: "x", mode: "replace" })).toBeNull();
    expect(applyAnchoredEdit("a b", { anchor: "a", replacement: "!", mode: "insert_after" })).toBe("a! b");
  });
});
