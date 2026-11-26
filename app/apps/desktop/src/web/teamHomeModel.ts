import { noteLabel } from "../lib/notePath";
import type { TeamHome } from "../lib/sidebarTypes";

// A team's linked home (picked option A, mockups + parity list in
// docs/design/team-spaces/): where the team sits, who leads it, who is in it,
// and its pages by kind. Every decision on the screen is made here; the
// component only draws it. The home is a FILTER over the one pool of pages:
// every row is a page the reader can already open, labelled with its team.

export type Home = TeamHome;
export type SectionKey = "knowledgeBase" | "projects" | "meetings" | "working" | "changed";

/** One drawn row: the page, then up to two quiet columns, then an optional badge. */
export interface HomeRow {
  docId: string;
  title: string;
  cells: string[];
  badge: { label: string; tone: "verified" | "review" | "draft" } | null;
  /** One team's knowledge base reads "Verified · Nov 12" (badge first); a roll-up's "Deal desk · Verified". */
  badgeFirst?: boolean;
}

export interface HomeSection {
  key: SectionKey;
  title: string;
  total: number;
  rows: HomeRow[];
  /** What the section says when it has no pages. */
  empty: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 24" for a calendar day `YYYY-MM-DD` (never shifted by the time zone). */
export function shortDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
  if (!m) return "";
  return `${MONTHS[Number(m[2]) - 1] ?? ""} ${Number(m[3])}`;
}

function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** "today", "yesterday", else "Nov 24", in the reader's own time zone. */
export function whenLabel(iso: string, now: Date): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const day = localDay(t);
  if (day === localDay(now)) return "today";
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (day === localDay(y)) return "yesterday";
  return shortDay(day);
}

function people(n: number | null): string {
  if (n === null || n <= 0) return "";
  return `${n} ${n === 1 ? "person" : "people"}`;
}

const KB_BADGE = {
  verified: { label: "Verified", tone: "verified" },
  in_review: { label: "In review", tone: "review" },
  draft: { label: "Draft", tone: "draft" },
} as const;

const CHANGE_WORD = { published: "published", new: "new", draft: "draft", edited: "edited" } as const;

/**
 * The four sections in the mockup's order (2 columns: Knowledge base and
 * Projects on top, Meetings and the fourth below). The fourth is "Working
 * pages" for one team and "What changed this week" for a roll-up.
 * In a roll-up the middle column names the page's team (the exec sees which
 * team it came from); in one team it names the owner or the date.
 */
export function homeSections(home: Home, now: Date): HomeSection[] {
  const { sections, team } = home;
  const teamCell = (t: string | null) => t ?? team.name;
  const out: HomeSection[] = [
    {
      key: "knowledgeBase",
      title: "Knowledge base",
      total: sections.knowledgeBase.total,
      empty: "Nothing verified yet.",
      rows: sections.knowledgeBase.items.map((i) => ({
        docId: i.docId,
        title: noteLabel(i.relPath),
        cells: [team.rollup ? teamCell(i.team) : shortDay(i.updatedAt)],
        badge: KB_BADGE[i.status] ?? null,
        badgeFirst: !team.rollup,
      })),
    },
    {
      key: "projects",
      title: "Projects",
      total: sections.projects.total,
      empty: "No projects yet.",
      rows: sections.projects.items.map((i) => ({
        docId: i.docId,
        title: noteLabel(i.relPath),
        cells: [team.rollup ? teamCell(i.team) : (i.owner ?? ""), i.status ?? ""],
        badge: null,
      })),
    },
    {
      key: "meetings",
      title: "Meetings",
      total: sections.meetings.total,
      empty: "No meeting notes yet.",
      rows: sections.meetings.items.map((i) => ({
        docId: i.docId,
        title: noteLabel(i.relPath),
        cells: [shortDay(i.date), people(i.people)],
        badge: null,
      })),
    },
  ];
  if (sections.changed) {
    out.push({
      key: "changed",
      title: "What changed this week",
      total: sections.changed.total,
      empty: "Nothing changed this week.",
      rows: sections.changed.items.map((i) => ({
        docId: i.docId,
        title: `${noteLabel(i.relPath)} · ${CHANGE_WORD[i.change] ?? "edited"}`,
        cells: [teamCell(i.team), whenLabel(i.updatedAt, now)],
        badge: null,
      })),
    });
  } else if (sections.working) {
    out.push({
      key: "working",
      title: "Working pages",
      total: sections.working.total,
      empty: "No working pages yet.",
      rows: sections.working.items.map((i) => ({
        docId: i.docId,
        title: noteLabel(i.relPath),
        cells: [i.editor ?? "", whenLabel(i.updatedAt, now)],
        badge: null,
      })),
    });
  }
  return out;
}

/** A chip or crumb that may open a space: only a team that is one of the reader's spaces here. */
export interface TeamLink {
  groupId: string;
  name: string;
  /** The reader can switch to it (it is one of their spaces in this workspace). */
  opens: boolean;
}

/** The properties card: "Part of" for one team, "Teams" for a roll-up. */
export interface HomeCard {
  partOf: { chip: TeamLink; above: string | null } | null;
  lead: { name: string; color: string | null } | null;
  teams: TeamLink[] | null;
  /** "and 2 more teams": teams under a roll-up the reader cannot open, never named. */
  teamsMore: string | null;
  people: { faces: { name: string; color: string | null }[]; text: string };
}

export function homeCard(home: Home, isSpace: (groupId: string) => boolean): HomeCard {
  const { team } = home;
  const link = (t: { groupId: string; name: string; isSpace: boolean }): TeamLink => ({
    groupId: t.groupId,
    name: t.name,
    opens: t.isSpace && isSpace(t.groupId),
  });
  const parent = team.chain[team.chain.length - 1];
  const grand = team.chain[team.chain.length - 2];
  const count = team.people.count;
  const faces = team.people.sample;
  const text = team.rollup
    ? `${count} across ${team.teamCount + 1} teams`
    : faces.length === 0
      ? `${count} ${count === 1 ? "person" : "people"}`
      : count > faces.length
        ? `and ${count - faces.length} more`
        : "";
  return {
    partOf: !team.rollup && parent ? { chip: link(parent), above: grand ? grand.name : null } : null,
    lead: team.lead,
    teams: team.rollup ? team.children.map(link) : null,
    teamsMore: team.rollup ? moreTeams(team.hiddenTeams ?? 0, team.children.length > 0) : null,
    people: { faces: team.rollup ? [] : faces, text },
  };
}

function moreTeams(n: number, afterChips: boolean): string | null {
  if (n <= 0) return null;
  const noun = n === 1 ? "team" : "teams";
  return afterChips ? `and ${n} more ${noun}` : `${n} ${noun}`;
}

/**
 * The top bar's trail: the teams above, nearest last, then this team. A team
 * at the top of the tree sits under the company ("Demo Co › Sales").
 */
export function homeTrail(home: Home, companyName: string, isSpace: (groupId: string) => boolean): TeamLink[] {
  const { team } = home;
  const above: TeamLink[] =
    team.chain.length > 0
      ? team.chain.map((t) => ({ groupId: t.groupId, name: t.name, opens: t.isSpace && isSpace(t.groupId) }))
      : [{ groupId: "", name: companyName, opens: true }];
  return [...above, { groupId: team.groupId, name: team.name, opens: false }];
}

/** Two letters for a face: "Dana Ruiz" → "DR". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const a = Array.from(parts[0])[0] ?? "";
  const b = parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] ?? "") : "";
  return (a + b).toUpperCase();
}
