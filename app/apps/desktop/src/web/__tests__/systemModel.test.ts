import { describe, expect, it } from "vitest";
import {
  alertNote,
  attentionLine,
  bars,
  bytes,
  cpuLine,
  fullIn,
  memoryLine,
  parseSystemTab,
  problemTimes,
  serverWideNote,
  storageBreakdown,
  statusWord,
  storageLine,
  tabsFor,
  timesCell,
  uptime,
  whenLabel,
} from "../systemModel";
import type { SystemOverview } from "../../lib/api";

const GB = 1024 ** 3;

const storage = (over: Partial<SystemOverview["storage"]> = {}): SystemOverview["storage"] => ({
  usedBytes: 31 * GB,
  limitBytes: 50 * GB,
  filesBytes: 24.6 * GB,
  historyBytes: 4 * GB,
  otherBytes: 1.8 * GB,
  growthBytes: 3.6 * GB,
  spanDays: 30,
  fullInDays: 270,
  alertPct: 80,
  ...over,
});

describe("tabs", () => {
  it("a server admin gets all five, a tenant admin the audit log and the search index", () => {
    expect(tabsFor({ serverWide: true }).map((t) => t.label)).toEqual(["Overview", "Problems", "Audit log", "Connect monitoring", "Search index"]);
    expect(tabsFor({ serverWide: true }).find((t) => t.id === "search")?.short).toBe("Search");
    expect(tabsFor({ serverWide: false }).map((t) => t.id)).toEqual(["audit", "search"]);
    expect(tabsFor(null)).toEqual([]);
  });

  it("reads ?tab= and never opens a tab this admin does not have", () => {
    expect(parseSystemTab("?tab=problems", { serverWide: true })).toBe("problems");
    expect(parseSystemTab("", { serverWide: true })).toBe("overview");
    expect(parseSystemTab("?tab=overview", { serverWide: false })).toBe("audit");
    expect(parseSystemTab("?tab=nope", { serverWide: true })).toBe("overview");
    expect(parseSystemTab("?tab=search", { serverWide: false })).toBe("search");
  });

  it("explains a missing server view", () => {
    expect(serverWideNote({ serverWide: true, reason: null })).toBeNull();
    expect(serverWideNote({ serverWide: false, reason: "Set SYSTEM_ADMIN_EMAILS." })).toBe("Set SYSTEM_ADMIN_EMAILS.");
  });
});

describe("overview words", () => {
  it("sizes and uptime", () => {
    expect(bytes(31 * GB)).toBe("31 GB");
    expect(bytes(1.1 * GB)).toBe("1.1 GB");
    expect(bytes(640 * 1024 * 1024)).toBe("640 MB");
    expect(uptime(12 * 86400 + 5)).toBe("up 12 days");
    expect(uptime(3 * 3600)).toBe("up 3 hours");
    expect(uptime(10)).toBe("up 1 min");
  });

  it("the yellow line keeps the server's reasons and says the rest is fine", () => {
    expect(attentionLine({ attention: [] })).toBeNull();
    expect(attentionLine({ attention: [{ id: "email", tone: "warn", text: "Email is failing (14 today)" }] })).toEqual({
      text: "Email is failing (14 today). Everything else is fine.",
      tone: "warn",
    });
    expect(attentionLine({ attention: [{ id: "crash", tone: "bad", text: "x" }, { id: "email", tone: "warn", text: "y" }] })?.tone).toBe("bad");
  });

  it("cpu, memory and storage lines", () => {
    expect(cpuLine({ pct: 23, cores: 4, peak: { pct: 62, at: "2026-11-24T10:00:00Z" } }, "UTC")).toBe("of 4 cores · peak 62% Tue 10am");
    expect(cpuLine({ pct: 3, cores: 1, peak: null })).toBe("of 1 core");
    expect(memoryLine({ usedBytes: 1.1 * GB, limitBytes: 2 * GB, heapUsedBytes: 0, heapLimitBytes: 0 })).toBe("of 2 GB · 55%");
    expect(storageLine(storage())).toEqual({ text: "of 50 GB · full in about 9 months", warn: false });
    expect(storageLine(storage({ fullInDays: 120 })).warn).toBe(true);
    expect(storageLine(storage({ usedBytes: 41 * GB, fullInDays: null }))).toEqual({ text: "of 50 GB · 82%", warn: true });
    expect(storageLine(storage({ limitBytes: null })).text).toMatch(/STORAGE_LIMIT_GB/);
    expect(storageBreakdown(storage())).toBe("+3.6 GB in 30 days · files 24.6 GB · database 5.8 GB");
    expect(fullIn(null)).toBeNull();
    expect(fullIn(12)).toBe("full in about 12 days");
    expect(fullIn(1000)).toBe("full in about 3 years");
  });

  it("the status word follows the mockup: warnings keep it Healthy", () => {
    expect(statusWord("healthy")).toEqual({ text: "Healthy", tone: "ok" });
    expect(statusWord("attention")).toEqual({ text: "Healthy", tone: "ok" });
    expect(statusWord("trouble")).toEqual({ text: "In trouble", tone: "bad" });
  });

  it("bars never hide a day with a value", () => {
    expect(bars([0, 1, 100])).toEqual([0, 4, 100]);
    expect(bars([0, 0])).toEqual([0, 0]);
  });
});

describe("problems and audit rows", () => {
  const now = new Date("2026-11-29T20:00:00Z");
  it("times and when", () => {
    expect(timesCell({ today: 14, count: 30 })).toBe("14 today");
    expect(timesCell({ today: 0, count: 3 })).toBe("3");
    expect(problemTimes({ today: 14, count: 20, firstSeen: "2026-11-29T08:02:00Z", lastSeen: "2026-11-29T19:49:00Z" }, now, "UTC")).toBe(
      "14 times today · first 8:02 AM · last 11 min ago",
    );
    expect(whenLabel("2026-11-29T14:14:00Z", now, "UTC")).toBe("Today, 2:14 PM");
    expect(whenLabel("2026-11-28T09:00:00Z", now, "UTC")).toBe("Yesterday");
    expect(whenLabel("2026-11-27T09:00:00Z", now, "UTC")).toBe("Nov 27");
    expect(whenLabel("2025-11-27T09:00:00Z", now, "UTC")).toBe("Nov 27, 2025");
  });

  it("alert note says why an alert would not arrive", () => {
    expect(alertNote({ canSend: false, storageLimitSet: true, recipients: 2 })).toMatch(/No email/);
    expect(alertNote({ canSend: true, storageLimitSet: true, recipients: 0 })).toMatch(/SYSTEM_ADMIN_EMAILS/);
    expect(alertNote({ canSend: true, storageLimitSet: false, recipients: 2 })).toMatch(/STORAGE_LIMIT_GB/);
    expect(alertNote({ canSend: true, storageLimitSet: true, recipients: 1 })).toBe("Goes to 1 person.");
  });
});
