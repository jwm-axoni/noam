import { describe, expect, it } from "vitest";
import type { UsageReport } from "../../lib/api";
import {
  activeShare,
  agoShort,
  attentionReason,
  barHeights,
  dayLabel,
  helpfulLine,
  helpfulPercent,
  initials,
  nextVote,
  timelineRows,
  usageCsv,
  viewsDelta,
} from "../analyticsModel";

describe("analytics model", () => {
  it("says how helpful a page is in plain words", () => {
    expect(helpfulLine({ yes: 38, no: 3 })).toBe("93% · 38 of 41");
    expect(helpfulLine({ yes: 0, no: 0 })).toBe("No votes yet");
    expect(helpfulPercent({ yes: 1, no: 1 })).toBe("50%");
    expect(helpfulPercent({ yes: 0, no: 0 })).toBe("—");
  });

  it("scales bars to the tallest and keeps a busy day visible", () => {
    expect(barHeights([0, 1, 100])).toEqual([0, 4, 100]);
    expect(barHeights([0, 0])).toEqual([0, 0]);
    expect(barHeights([5, 10])).toEqual([50, 100]);
  });

  it("labels days and short times", () => {
    expect(dayLabel("2026-10-30")).toBe("Oct 30");
    const now = Date.parse("2026-11-29T12:00:00Z");
    expect(agoShort("2026-11-29T11:59:30Z", now)).toBe("now");
    expect(agoShort("2026-11-29T09:00:00Z", now)).toBe("3h");
    expect(agoShort("2026-11-27T12:00:00Z", now)).toBe("2d");
    expect(agoShort("2026-10-29T12:00:00Z", now)).toBe("4w");
  });

  it("builds the timeline from edits, comments and agent reads", () => {
    const rows = timelineRows({
      days: 30,
      agentReads: 41,
      recent: [
        { kind: "edited", name: "Priya Nair", at: "2026-11-27T10:00:00Z" },
        { kind: "commented", name: null, at: "2026-11-26T10:00:00Z" },
      ],
    });
    expect(rows.map((r) => r.text)).toEqual(["Priya Nair edited", "Someone commented", "Agents read it 41 times in 30 days"]);
    expect(timelineRows({ days: 7, agentReads: 1, recent: [] }).map((r) => r.text)).toEqual(["Agents read it once in 7 days"]);
    expect(timelineRows({ days: 7, agentReads: 0, recent: [] })).toEqual([]);
  });

  it("toggles a vote: the same thumb takes it back", () => {
    expect(nextVote(null, true)).toBe(true);
    expect(nextVote(true, true)).toBeNull();
    expect(nextVote(true, false)).toBe(false);
    expect(nextVote(false, false)).toBeNull();
  });

  it("writes the tiles' small lines", () => {
    expect(viewsDelta(112, 100, 30)).toEqual({ text: "+12% vs last 30 days", down: false });
    expect(viewsDelta(50, 100, 7)).toEqual({ text: "-50% vs last 7 days", down: true });
    expect(viewsDelta(10, 0, 30)).toBeNull();
    expect(activeShare(486, 712)).toBe("of 712 members · 68%");
    expect(initials("Priya Nair")).toBe("PN");
    expect(initials("cher")).toBe("CH");
    expect(initials(null)).toBe("?");
  });

  it("downloads the report as CSV, with formula-looking cells defused", () => {
    const r: UsageReport = {
      days: 30,
      members: 3,
      activePeople: 2,
      pageViews: 5,
      previousPageViews: 0,
      pagesEdited: 1,
      editors: 1,
      agentReads: 0,
      agents: 0,
      daily: [{ day: "2026-11-29", people: 2 }],
      spaces: [{ name: "HR, People", people: 2, views: 5, helpful: { yes: 1, no: 0 } }],
      topPages: [{ docId: "d", vaultId: "v", relPath: "=cmd.md", people: 2, views: 5, helpful: { yes: 0, no: 0 } }],
      needsAttention: [
        { docId: "o", vaultId: "v", relPath: "HR/Old.md", people: 0, views: 0, helpful: { yes: 0, no: 0 }, reason: "unread", notHelpful: 0, lastViewedAt: null },
      ],
    };
    const csv = usageCsv(r);
    expect(csv).toContain('"HR, People",2,5,100%');
    expect(csv).toContain("'=cmd.md,2,5,—");
    expect(csv).toContain("HR/Old.md,No views in 90 days");
    expect(attentionReason({ ...r.needsAttention[0], reason: "not_helpful", notHelpful: 9 })).toBe("9 said not helpful");
  });
});
