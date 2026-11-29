import { describe, expect, it } from "vitest";
import { messageShape, redact, scrubString, supportSafe } from "../src/system/redact.js";
import { fromConsoleArgs } from "../src/system/log.js";
import { forecast } from "../src/system/stats.js";
import { hintFor, areaLabel } from "../src/system/hints.js";
import { auditCsv, type AuditRow } from "../src/system/audit.js";
import { fingerprintOf } from "../src/system/problems.js";

/** Pure parts of Settings > System (migration 055): redaction, grouping, forecast, CSV. */

describe("redaction", () => {
  it("removes credentials from strings", () => {
    const s = scrubString(
      "postgres://app:hunter2@db:5432/x Bearer abcdefghijklmnop mcp_abcdefghijk1234 ?token=xyz&ok=1 " +
        // A JWT-shaped value, assembled so no literal token sits in the source.
        ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiIxMjM0NTYifQ", "c2lnbmF0dXJlLXZhbHVl"].join(".") + " " +
        "a".repeat(10) + "0123456789abcdef0123456789abcdef01234567",
    );
    expect(s).not.toContain("hunter2");
    expect(s).not.toContain("abcdefghijklmnop");
    expect(s).not.toContain("mcp_abcdefghijk1234");
    expect(s).toContain("?token=[removed]&ok=1");
    expect(s).not.toContain("hbGciOiJIUzI1NiJ9");
  });

  it("keeps a long file path", () => {
    const path = "/srv/noam/app/apps/server/dist/http/routes/knowledge-base-settings.js";
    expect(scrubString(path)).toBe(path);
  });

  it("drops secret-named keys at any depth", () => {
    const out = redact({ a: 1, password: "x", nested: { apiKey: "y", authorization: "Bearer z", fine: "ok" } }) as any;
    expect(out.password).toBe("[removed]");
    expect(out.nested.apiKey).toBe("[removed]");
    expect(out.nested.authorization).toBe("[removed]");
    expect(out.nested.fine).toBe("ok");
    expect(out.a).toBe(1);
  });

  it("support text never carries an email", () => {
    expect(supportSafe("failed to send to alex@example.com")).not.toContain("alex@example.com");
  });
});

describe("grouping", () => {
  it("one problem whatever the ids, numbers and emails in the message", () => {
    expect(messageShape("could not reach 10.0.0.4 after 3000 ms for alex@example.com")).toBe(
      messageShape("could not reach 10.0.0.9 after 15 ms for sam@example.org"),
    );
    expect(fingerprintOf("error", "email", "timeout after 30s")).toBe(fingerprintOf("error", "email", "timeout after 5s"));
    expect(fingerprintOf("error", "email", "x")).not.toBe(fingerprintOf("warning", "email", "x"));
  });

  it("reads the area off a [tag] console line", () => {
    expect(fromConsoleArgs(["[scim]", new Error("boom")])).toMatchObject({ area: "scim" });
    expect(fromConsoleArgs(["[vault-channel] dropped", 3]).area).toBe("vault-channel");
    expect(fromConsoleArgs(["plain message"]).area).toBe("server");
  });

  it("every area has a plain name and every problem a hint", () => {
    expect(areaLabel("scim")).toBe("Directory sync");
    const h = hintFor("email", "SMTP connection timeout", null);
    expect(h.title.length).toBeGreaterThan(0);
    expect(h.fix.length).toBeGreaterThan(0);
  });
});

describe("storage forecast", () => {
  const GB = 1024 ** 3;
  it("says when storage fills at the current pace", () => {
    const f = forecast(
      [
        { day: "2026-11-01", dbBytes: 10 * GB },
        { day: "2026-11-11", dbBytes: 20 * GB },
      ],
      20 * GB,
      50 * GB,
    );
    expect(f.spanDays).toBe(10);
    expect(f.perDayBytes).toBe(GB);
    expect(f.fullInDays).toBe(30);
  });

  it("no date without a limit, without growth, or with one day of data", () => {
    expect(forecast([{ day: "2026-11-01", dbBytes: GB }], GB, 10 * GB).fullInDays).toBeNull();
    expect(
      forecast(
        [
          { day: "2026-11-01", dbBytes: GB },
          { day: "2026-11-10", dbBytes: GB },
        ],
        GB,
        10 * GB,
      ).fullInDays,
    ).toBeNull();
    expect(
      forecast(
        [
          { day: "2026-11-01", dbBytes: GB },
          { day: "2026-11-10", dbBytes: 2 * GB },
        ],
        2 * GB,
        null,
      ).fullInDays,
    ).toBeNull();
  });
});

describe("audit CSV", () => {
  it("defuses spreadsheet formulas and quotes commas", () => {
    const row: AuditRow = {
      id: "1",
      at: "2026-11-29T00:00:00.000Z",
      actor: { kind: "user", id: "u", name: "=HYPERLINK(\"x\")" },
      area: "members",
      areaLabel: "Members",
      action: "member.remove",
      summary: "Removed Sam, from the workspace",
      target: null,
      details: {},
    };
    const csv = auditCsv([row]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(`"Removed Sam, from the workspace"`);
  });
});
