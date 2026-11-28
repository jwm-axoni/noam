import { describe, expect, it } from "vitest";
import {
  GRANT_MEMORY_KEY,
  GRANT_MEMORY_MAX,
  absolutePath,
  grantToRemember,
  initialLocalGrant,
  rememberGrant,
  rememberedGrant,
  type GrantStorage,
} from "../localNotes";

function memory(): GrantStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("the grant a note from the folder opens with", () => {
  it("is editable before the server answers only when the server's last word was edit", () => {
    expect(initialLocalGrant("edit")).toBe("edit");
    expect(initialLocalGrant("view")).toBe("unknown");
    expect(initialLocalGrant("none")).toBe("unknown");
    expect(initialLocalGrant(null)).toBe("unknown");
  });

  it("remembers only what the server confirmed", () => {
    expect(grantToRemember("synced", false)).toBe("edit");
    expect(grantToRemember("synced", true)).toBe("view");
    expect(grantToRemember("read-only", false)).toBe("view");
    expect(grantToRemember("no-access", false)).toBe("none");
    expect(grantToRemember("deleted", false)).toBe("none");
    for (const s of ["connecting", "offline", "error", "too-large"] as const) expect(grantToRemember(s, false)).toBeNull();
  });

  it("is kept per person and per note, newest wins, a downgrade sticks", () => {
    const s = memory();
    rememberGrant(s, "u1", "d1", "edit");
    rememberGrant(s, "u2", "d1", "view");
    expect(rememberedGrant(s, "u1", "d1")).toBe("edit");
    expect(rememberedGrant(s, "u2", "d1")).toBe("view");
    expect(rememberedGrant(s, "u1", "d2")).toBeNull();
    rememberGrant(s, "u1", "d1", "view");
    expect(rememberedGrant(s, "u1", "d1")).toBe("view");
  });

  it("is capped, dropping the oldest notes first", () => {
    const s = memory();
    for (let i = 0; i < GRANT_MEMORY_MAX + 5; i++) rememberGrant(s, "u", `d${i}`, "edit");
    expect(JSON.parse(s.data.get(GRANT_MEMORY_KEY)!)).toHaveLength(GRANT_MEMORY_MAX);
    expect(rememberedGrant(s, "u", "d0")).toBeNull();
    expect(rememberedGrant(s, "u", `d${GRANT_MEMORY_MAX + 4}`)).toBe("edit");
  });

  it("survives a broken or missing store", () => {
    const s = memory();
    s.data.set(GRANT_MEMORY_KEY, "{not json");
    expect(rememberedGrant(s, "u", "d")).toBeNull();
    rememberGrant(s, "u", "d", "edit");
    expect(rememberedGrant(s, "u", "d")).toBe("edit");
    expect(rememberedGrant(null, "u", "d")).toBeNull();
    expect(() => rememberGrant(null, "u", "d", "edit")).not.toThrow();
  });
});

describe("absolutePath", () => {
  it("joins the folder and a vault path", () => {
    expect(absolutePath("/vaults/Demo", "HR/Policies")).toBe("/vaults/Demo/HR/Policies");
    expect(absolutePath("/vaults/Demo/", "/HR")).toBe("/vaults/Demo/HR");
    expect(absolutePath("/vaults/Demo", "")).toBe("/vaults/Demo");
    expect(absolutePath(null, "HR")).toBeNull();
  });
});
