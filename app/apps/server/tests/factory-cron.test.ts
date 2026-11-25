import { describe, expect, it } from "vitest";
import { CronError, isValidTimeZone, nextFireAfter, parseCron } from "../src/factory/cron.js";

/** The 5-field cron parser and next-fire calculator behind schedule triggers. */

const next = (expr: string, tz: string, after: string) =>
  nextFireAfter(parseCron(expr), tz, new Date(after))?.toISOString() ?? null;

describe("factory cron", () => {
  it("parses ranges, steps and lists", () => {
    const s = parseCron("5/10 1,3-5 */10 1-12/6 1-5");
    expect(s.minutes).toEqual([5, 15, 25, 35, 45, 55]);
    expect(s.hours).toEqual([1, 3, 4, 5]);
    expect([...s.days].sort((a, b) => a - b)).toEqual([1, 11, 21, 31]);
    expect([...s.months].sort((a, b) => a - b)).toEqual([1, 7]);
    expect(parseCron("0 0 * * 7").weekdays).toEqual(new Set([0]));
    expect(parseCron("  0   0 * *  *  ").source).toBe("0   0 * *  *");
  });

  it("refuses malformed expressions", () => {
    for (const bad of [
      "",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "5-1 * * * *",
      "*/0 * * * *",
      "1/2/3 * * * *",
      "* * * * MON",
      "* * L * *",
      "? * * * *",
      "1-2-3 * * * *",
      "-1 * * * *",
      ",1 * * * *",
    ]) {
      expect(() => parseCron(bad), bad).toThrow(CronError);
    }
    expect(() => parseCron(42)).toThrow(CronError);
  });

  it("finds the next fire strictly after the instant", () => {
    expect(next("*/15 * * * *", "UTC", "2026-11-25T10:00:00Z")).toBe("2026-11-25T10:15:00.000Z");
    expect(next("*/15 * * * *", "UTC", "2026-11-25T10:07:30Z")).toBe("2026-11-25T10:15:00.000Z");
    expect(next("0 9 * * 1-5", "Europe/Berlin", "2026-11-27T10:00:00Z")).toBe("2026-11-30T08:00:00.000Z");
    expect(next("0 0 1 1 *", "UTC", "2026-11-25T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(next("59 23 31 12 *", "UTC", "2026-12-31T23:59:00Z")).toBe("2027-12-31T23:59:00.000Z");
  });

  it("day of month and weekday combine with OR when both are restricted", () => {
    // Fridays OR the 13th: from Sun 2026-12-06, Fri the 11th comes before the 13th.
    expect(next("0 0 13 * 5", "UTC", "2026-12-06T00:00:00Z")).toBe("2026-12-11T00:00:00.000Z");
    expect(next("0 0 13 * 5", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-13T00:00:00.000Z");
    // Only the weekday restricted: AND with every day.
    expect(next("0 0 * * 5", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-18T00:00:00.000Z");
  });

  it("handles leap days and impossible dates", () => {
    expect(next("0 0 29 2 *", "UTC", "2026-03-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
    expect(next("0 0 31 2 *", "UTC", "2026-03-01T00:00:00Z")).toBeNull();
  });

  it("spring forward: a skipped wall time fires shifted by the gap, once", () => {
    // New York, 2026-03-08 02:00 EST -> 03:00 EDT. 02:30 does not exist.
    expect(next("30 2 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-08T07:30:00.000Z");
    expect(next("30 2 * * *", "America/New_York", "2026-03-08T07:30:00Z")).toBe("2026-03-09T06:30:00.000Z");
    // A time after the gap is unaffected.
    expect(next("0 9 * * *", "America/New_York", "2026-03-08T00:00:00Z")).toBe("2026-03-08T13:00:00.000Z");
  });

  it("fall back: a repeated wall time fires once, at the first occurrence", () => {
    // New York, 2026-11-01 02:00 EDT -> 01:00 EST. 01:30 happens twice.
    expect(next("30 1 * * *", "America/New_York", "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z")).toBe("2026-11-02T06:30:00.000Z");
    // Even when asked from inside the second 01:xx hour.
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T06:10:00Z")).toBe("2026-11-02T06:30:00.000Z");
    expect(next("0 2 * * *", "America/New_York", "2026-11-01T05:30:00Z")).toBe("2026-11-01T07:00:00.000Z");
  });

  it("validates timezones", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(5)).toBe(false);
  });
});

describe("factory cron, follow-ups", () => {
  it("across a DST gap picks the earliest real instant, not the first wall time", () => {
    // Lord Howe Island: 2026-10-04 02:00 (+10:30) -> 02:30 (+11). 02:15 is
    // skipped (shifted to 02:45 = 15:45Z) but 02:30 is real (15:30Z).
    expect(next("15,30 2 * * *", "Australia/Lord_Howe", "2026-10-03T14:00:00Z")).toBe("2026-10-03T15:30:00.000Z");
    expect(next("15,30 2 * * *", "Australia/Lord_Howe", "2026-10-03T15:30:00Z")).toBe("2026-10-03T15:45:00.000Z");
  });

  it("a stepped day field keeps its step (both predicates must hold)", () => {
    expect(next("0 0 */2 * *", "UTC", "2026-12-01T00:00:00Z")).toBe("2026-12-03T00:00:00.000Z");
    // */2 matches odd days; 2026-12-04 is a Friday (even), 2026-12-11 is a Friday (odd).
    expect(next("0 0 */2 * 5", "UTC", "2026-12-01T00:00:00Z")).toBe("2026-12-11T00:00:00.000Z");
  });

  it("*/1 in day-of-month or weekday counts as unrestricted", () => {
    expect(parseCron("0 0 */1 * 5").daysStar).toBe(true);
    // Fridays only (dom unrestricted), not every day.
    expect(next("0 0 */1 * 5", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-18T00:00:00.000Z");
    expect(next("0 0 13 * */1", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-13T00:00:00.000Z");
    // A restricted range is still restricted (classic OR).
    expect(next("0 0 1-31 * 5", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-12T00:00:00.000Z");
  });
});
