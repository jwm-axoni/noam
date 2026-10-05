import { describe, expect, it } from "vitest";
import type { LocalAgentInfo } from "../../ipc";
import { resolveChoice } from "../choice";

const agent = (id: LocalAgentInfo["id"]): LocalAgentInfo => ({ id, name: id, path: `/bin/${id}`, version: null });

describe("resolveChoice", () => {
  it("honours a usable saved pick", () => {
    expect(resolveChoice("api", [agent("claude")], true)).toBe("api");
    expect(resolveChoice("pi", [agent("claude"), agent("pi")], true)).toBe("pi");
  });

  it("falls through when the pick is no longer usable", () => {
    expect(resolveChoice("api", [agent("codex")], false)).toBe("codex");
    expect(resolveChoice("pi", [agent("codex")], true)).toBe("codex");
    expect(resolveChoice("pi", [], true)).toBe("api");
  });

  it("prefers a local agent, Claude Code first, before the API", () => {
    expect(resolveChoice(null, [agent("pi"), agent("claude")], true)).toBe("claude");
    expect(resolveChoice(null, [], true)).toBe("api");
    expect(resolveChoice(null, [], false)).toBeNull();
  });
});
