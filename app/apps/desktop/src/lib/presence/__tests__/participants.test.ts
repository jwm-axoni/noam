import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { presenceUser, withParticipantIdentity } from "../color";
import { PRESENCE_V1_FLAG_KEY } from "../flag";
import { ParticipantDirectory, resolveRemoteIdentity, type Participant } from "../participants";

const maya: Participant = {
  id: "p-maya",
  kind: "human",
  displayName: "Maya",
  color: "#2981fb",
  harness: null,
  createdAt: "2026-09-01T00:00:00Z",
};

describe("ParticipantDirectory", () => {
  it("resolves a known participant to its registry name and color", () => {
    const dir = new ParticipantDirectory([maya]);
    expect(dir.get("p-maya")).toBe(maya);
    expect(dir.resolve("p-maya", { name: "spoofed", color: "#000000" })).toEqual({
      name: "Maya",
      color: "#2981fb",
    });
  });

  it("falls back to the asserted values for an unknown or absent id", () => {
    const dir = new ParticipantDirectory([maya]);
    const fallback = { name: "Ada", color: "#047e67" };
    expect(dir.resolve("p-unknown", fallback)).toEqual(fallback);
    expect(dir.resolve(undefined, fallback)).toEqual(fallback);
    expect(new ParticipantDirectory([]).resolve("p-maya", fallback)).toEqual(fallback);
  });
});

describe("resolveRemoteIdentity (remote carets on desktop and web)", () => {
  const store = new Map<string, string>();
  beforeEach(() => vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null }));
  afterEach(() => {
    store.clear();
    vi.unstubAllGlobals();
  });

  it("the registry's name and color win for a known participant", () => {
    expect(resolveRemoteIdentity([maya], { participantId: "p-maya", name: "M", color: "#000000" })).toEqual({
      name: "Maya",
      color: "#2981fb",
    });
  });

  it("an unknown id keeps what the peer asserted, with defaults for missing fields", () => {
    expect(resolveRemoteIdentity([maya], { participantId: "p-x", name: "Lee", color: "#111111" })).toEqual({
      name: "Lee",
      color: "#111111",
    });
    expect(resolveRemoteIdentity([], {})).toEqual({ name: "Someone", color: "#30bced" });
  });

  it("with presence v1 off, the asserted identity is shown as is", () => {
    store.set(PRESENCE_V1_FLAG_KEY, "off");
    expect(resolveRemoteIdentity([maya], { participantId: "p-maya", name: "M", color: "#000000" })).toEqual({
      name: "M",
      color: "#000000",
    });
  });
});

describe("withParticipantIdentity", () => {
  it("applies the registry row to the awareness user, or keeps the base", () => {
    const base = presenceUser("u1", "Account Name", "online");
    expect(withParticipantIdentity(base, null)).toBe(base);
    expect(withParticipantIdentity(base, { participantId: "p-maya", name: "Maya", color: "#2981fb" })).toEqual({
      ...base,
      participantId: "p-maya",
      name: "Maya",
      color: "#2981fb",
    });
  });
});
