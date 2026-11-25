import { describe, expect, it } from "vitest";
import {
  addDays,
  formatIso,
  formatShort,
  monthGrid,
  parseDay,
  relativeLabel,
  shiftMonth,
  shortcuts,
} from "./datePickerModel";

describe("datePickerModel", () => {
  it("reads only real calendar days", () => {
    expect(parseDay("2026-12-05")).toEqual({ year: 2026, month: 12, day: 5 });
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("2026-13-01")).toBeNull();
    expect(parseDay("Dec 5")).toBeNull();
    expect(parseDay("2026-12-05T10:00")).toBeNull();
  });

  it("writes the stored form and the shown form", () => {
    expect(formatIso({ year: 2026, month: 3, day: 7 })).toBe("2026-03-07");
    expect(formatShort({ year: 2026, month: 12, day: 5 })).toBe("Dec 5, 2026");
  });

  it("lays a month out Monday first, six weeks", () => {
    const grid = monthGrid(2026, 12);
    expect(grid).toHaveLength(42);
    // December 2026 starts on a Tuesday: Monday Nov 30 leads.
    expect(grid[0]).toEqual({ day: { year: 2026, month: 11, day: 30 }, inMonth: false });
    expect(grid[1]).toEqual({ day: { year: 2026, month: 12, day: 1 }, inMonth: true });
    expect(grid.filter((c) => c.inMonth)).toHaveLength(31);
  });

  it("steps months across a year", () => {
    expect(shiftMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
  });

  it("counts days across month ends and daylight-saving changes", () => {
    const now = { year: 2026, month: 11, day: 25 };
    expect(relativeLabel({ year: 2026, month: 12, day: 5 }, now)).toBe("in 10 days");
    expect(relativeLabel(now, now)).toBe("today");
    expect(relativeLabel(addDays(now, 1), now)).toBe("tomorrow");
    expect(relativeLabel(addDays(now, -3), now)).toBe("3 days ago");
    expect(addDays({ year: 2026, month: 3, day: 7 }, 2)).toEqual({ year: 2026, month: 3, day: 9 });
    expect(shortcuts(now).map((s) => formatIso(s.day))).toEqual(["2026-11-25", "2026-12-02", "2026-12-25"]);
  });
});
