import { describe, expect, it } from "vitest";
import { connectionRow, connectionsErrorText, disconnectQuestion, initials, toolSetups } from "../myConnectionsModel";
import { parseRoute, settingsHref, isPersonalSettingsTab, VAULT_SETTINGS_ROWS } from "../routes";

const NOW = Date.parse("2026-11-29T20:00:00Z");
const URL = "https://notes.example.com/api/mcp";

describe("Your settings › Connections", () => {
  it("routes /settings/me/connections as a personal tab, never an admin row", () => {
    expect(parseRoute("/v/acme/settings/me/connections")).toEqual({ kind: "settings", vault: "acme", tab: "my-connections" });
    expect(settingsHref("acme", "my-connections")).toBe("/v/acme/settings/me/connections");
    expect(isPersonalSettingsTab("my-connections")).toBe(true);
    expect(VAULT_SETTINGS_ROWS.some((r) => (r.tab as string) === "my-connections")).toBe(false);
  });

  it("gives copy-ready setup for each tool, pointed at this server", () => {
    const rows = toolSetups(URL);
    expect(rows.map((r) => r.name)).toEqual(["Claude Code", "Codex", "Claude Desktop and Cowork", "Another tool"]);
    expect(rows[0].copy).toBe(`claude mcp add --transport http noam ${URL}\nclaude mcp login noam`);
    expect(rows[1].copy).toBe(`[mcp_servers.noam]\nurl = "${URL}"`);
    expect(rows[2].copy).toBe(URL);
    for (const r of rows) expect(r.copy).toContain(URL);
  });

  it("draws a browser sign-in row", () => {
    const row = connectionRow(
      { kind: "signin", id: "c1", name: "Claude Code", connectedAt: "2026-11-27T10:00:00Z", refreshedAt: "2026-11-29T19:56:00Z", expiresAt: "2026-12-27T00:00:00Z" },
      NOW,
    );
    expect(row).toEqual({ title: "Claude Code", meta: "Signed in Nov 27 · last active 4m ago · works as you", badge: "CC" });
  });

  it("draws a personal token row, including never used and expired", () => {
    const base = { kind: "token" as const, id: "t1", name: "laptop", tokenPrefix: "mcp_ab…", connectedAt: "2026-11-20T10:00:00Z", lastClient: "codex-cli/1.2" };
    expect(connectionRow({ ...base, lastUsedAt: "2026-11-28T18:00:00Z", expiresAt: "2027-02-18T00:00:00Z" }, NOW)).toEqual({
      title: "laptop · token mcp_ab…",
      meta: "Made Nov 20 · last used yesterday · stops working Feb 18",
      badge: "Cx",
    });
    expect(connectionRow({ ...base, lastUsedAt: null, expiresAt: "2026-11-01T00:00:00Z" }, NOW).meta).toBe("Made Nov 20 · never used · expired");
  });

  it("names badges from what the tool called itself", () => {
    expect(initials("Claude Code")).toBe("CC");
    expect(initials("codex-mcp-client")).toBe("Cx");
    expect(initials("Claude")).toBe("CD");
    expect(initials("Cursor")).toBe("Cu");
    expect(initials("my tool")).toBe("MT");
    expect(initials("  ")).toBe("?");
  });

  it("asks before disconnecting, in plain words", () => {
    expect(disconnectQuestion({ kind: "signin", id: "c", name: "Codex", connectedAt: "", refreshedAt: "", expiresAt: "" })).toMatch(/^Sign Codex out of this workspace\?/);
    expect(disconnectQuestion({ kind: "token", id: "t", name: "laptop", tokenPrefix: "", connectedAt: "", lastUsedAt: null, lastClient: null, expiresAt: null })).toMatch(/^Revoke laptop\?/);
    expect(connectionsErrorText(404)).toMatch(/already gone/);
    expect(connectionsErrorText(500)).toMatch(/Try again/);
  });
});
