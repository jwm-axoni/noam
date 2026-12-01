// ============================================================================
//  DEMO SHOWCASE — the part of the demo vault that exercises the web screens.
//
//  The bulk seed (seed-demo-org.ts) mirrors a source vault plus synthetic
//  journal notes, which by themselves have no note types, no teams, no
//  approvals, no factories, agents or sources and no private notes, so the
//  sidebar sections, the Needs review inbox and My notes all draw empty.
//  This adds a small, generic company handbook on top of it:
//
//    • typed notes (policy, project, decision, meeting, person) in team folders
//    • teams (groups) with folder grants, one of them view-only (padlocked)
//    • identity-provider departments (one with a steward and a folder grant), a
//      SCIM token, a pending invitation and sign-ins spread over the past weeks
//    • approvals and backdated edits, then a real governance sweep, so the
//      inbox shows overdue / stale / never-approved notes on its own data
//    • two factories, two agent participants and two connected sources
//    • HR and Legal as managed spaces, an egress allowlist of made-up model and
//      tool names, two service identities (one token each, plaintext thrown
//      away) and a few refused egress-log rows
//    • the owner's private My notes space with a few notes
//    • page covers on a few notes: built-in presets and three original
//      drawings (assets/, made for the demo, no outside photos)
//
//  Generic sample data only: no real company, product or person.
// ============================================================================

import { seedAnalyticsShowcase } from "./analyticsShowcase.js";
import { seedSystemShowcase } from "./systemShowcase.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Y from "yjs";

import { pool } from "../../src/db/pool.js";
import { appendUpdate } from "../../src/yjs/persistence.js";
import { recordApproval } from "../../src/approvals/store.js";
import { seedCompanyKnowledgeBase, seedKnowledgeBase } from "./kbShowcase.js";
import { contextAround, findQuote } from "../../src/comments/store.js";
import { ensurePersonalSpace } from "../../src/registry/personal-space.js";
import { ensureFeatureDefaults } from "../../src/features/store.js";
import { createFilter } from "../../src/filters/store.js";
import { saveTypeDef } from "../../src/pagetypes/store.js";
import { databaseText, type DatabaseViewMode } from "../../src/knowledge/database-page.js";
import { noteTeams } from "../../src/groups/note-teams.js";
import { seedGroup, seedGroupMember, seedGroupShare } from "../../tests/helpers/seed.js";
import { mintScimToken } from "../../src/scim/tokens.js";
import { createServiceIdentity, mintServiceToken } from "../../src/mcp/service-tokens.js";

const DAY = 86_400_000;

export interface ShowcaseInput {
  orgId: string;
  vaultId: string;
  ownerId: string;
  /** Every team member's user id, owner first. */
  userIds: string[];
  /** Display names in the same order as `userIds`. */
  names: string[];
  /**
   * Seed Settings › System's samples, problems and admin changes (default true).
   * The retrieval eval turns it off: it reads none of it, and its storage probe
   * (`pg_database_size`) can outlast the statement timeout on a loaded host.
   */
  system?: boolean;
}

export interface ShowcaseResult {
  /** relPath → docId for every note this step wrote. */
  docIdByPath: Map<string, string>;
}

/** A meeting's calendar day, `n` days before the seed runs. */
function daysAgoDate(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

interface Planned {
  path: string;
  /** The page's `type`; "" writes none (a page a type files by its properties). */
  type: string;
  /** Index into the team for the author (and frontmatter `owner`). */
  author: number;
  body: string;
  /** Approve this text (the note's live body, unless `approvedBody` is set). */
  approve?: { daysAgo: number; by: number };
  /** An older text that was approved; the live body differs from it (drift). */
  approvedBody?: string;
  /** Backdate the note's creation and last edit (fractions of a day are fine). */
  editedDaysAgo?: number;
  /** Extra flat frontmatter after `type`/`owner` (the table and board views read these). */
  props?: Record<string, string>;
  /**
   * A page cover: a built-in `preset:<id>` or one of `COVER_IMAGES` by key,
   * stored in the frontmatter the web, desktop and public page all read.
   */
  cover?: { preset: string } | { image: keyof typeof COVER_IMAGES; y?: number };
  /**
   * A database page: its settings go where the frontmatter would, and `body` is
   * its description. Its rows are the pages of `type` (`knowledge/database-page.ts`).
   */
  database?: { type: string; view?: DatabaseViewMode; columns?: string[]; group?: string; sort?: string };
}

/**
 * Original cover art drawn for the demo (no outside photos), uploaded as
 * blobs named like a web cover upload (`attachments/cover-<hash>.jpg`) so the
 * cover gallery's "Used in this vault" row finds them.
 */
const COVER_IMAGES = {
  hills: "cover-dawn-hills.jpg",
  harbor: "cover-harbor.jpg",
  confetti: "cover-confetti.jpg",
} as const;

/** Folders the showcase owns, and which team edits (or only views) each. */
/** `preset` is the built-in feature preset the team gets (Vault settings → Features). */
const TEAM_FOLDERS: Array<{
  team: string;
  folder: string;
  permission: "edit" | "view";
  preset: "simple" | "standard" | "power";
}> = [
  { team: "HR", folder: "HR", permission: "edit", preset: "simple" },
  { team: "Sales", folder: "Sales", permission: "edit", preset: "simple" },
  { team: "Legal", folder: "Legal", permission: "view", preset: "simple" },
  { team: "Engineering", folder: "Engineering", permission: "edit", preset: "power" },
  { team: "IT", folder: "IT", permission: "edit", preset: "standard" },
];

const PLAN: Planned[] = [
  // HR policies
  {
    path: "HR/Policies/Expense reimbursement.md",
    type: "policy",
    author: 2,
    body:
      "This policy explains what we reimburse, how to file a claim and how fast you get paid. It applies to every employee and contractor on payroll.\n\n## What we cover\n\n| Category | Limit | Receipt needed |\n| --- | --- | --- |\n| Meals while travelling | $75 per day | Over $25 |\n| Client entertainment | $120 per guest | Always |\n| Home-office equipment | $600 per year | Always |\n\n## Filing a claim\n\n- File within **30 days** of the expense in the finance portal.\n- Claims over $1,000 need your manager's approval first, see [[Travel booking policy]].\n- Reimbursements land in the next payroll run after approval.\n",
    approvedBody:
      "This policy explains what we reimburse and how to file a claim.\n\n- File within 30 days of the expense.\n- Meals while travelling: $60 per day.\n",
    approve: { daysAgo: 60, by: 2 },
    editedDaysAgo: 41,
    cover: { preset: "sand" },
  },
  // The People department's knowledge base (Space settings › Knowledge base):
  // two published pages, one of them with a rule of its own.
  {
    path: "HR/Knowledge base/How to request time off.md",
    type: "guide",
    author: 1,
    body: "Ask your manager in the HR tool at least two weeks ahead. Approved time off shows on the team calendar the next day.\n",
    approve: { daysAgo: 12, by: 1 },
    editedDaysAgo: 12,
  },
  {
    path: "HR/Knowledge base/Benefits overview.md",
    type: "policy",
    author: 1,
    body: "Health, dental and vision start on your first day. Open enrollment runs every November.\n",
    approve: { daysAgo: 40, by: 1 },
    editedDaysAgo: 40,
  },
  {
    path: "HR/Policies/Remote work.md",
    type: "policy",
    author: 2,
    body:
      "Who can work remotely, core hours across time zones, the home-office stipend and how equipment is shipped.\n\n## Core hours\n\nCore hours are 11:00 to 15:00 in your own time zone. Meetings that need everyone go inside them, and recordings go to the team channel.\n\n## Home-office stipend\n\nThe home-office stipend is $600 a year for a desk, chair or monitor. Submit receipts within 30 days through the expense tool.\n\n## Equipment\n\nIT ships a laptop within five working days of your start date. Monitors and chairs are bought with the stipend.\n",
    approve: { daysAgo: 0.08, by: 2 },
    editedDaysAgo: 0.1,
    cover: { preset: "sea" },
  },
  {
    path: "HR/Policies/Parental leave.md",
    type: "policy",
    author: 5,
    body:
      "Sixteen weeks paid for every parent, a phased return, and how leave interacts with the annual review cycle.\n",
    approve: { daysAgo: 400, by: 2 },
    editedDaysAgo: 420,
  },
  {
    path: "HR/Policies/Working hours.md",
    type: "policy",
    author: 5,
    body: "Standard working hours, overtime and how to record time off.\n",
    editedDaysAgo: 210,
  },
  {
    path: "HR/Onboarding/Your first week.md",
    type: "doc",
    author: 2,
    body:
      "Welcome aboard. Day one is laptop setup and accounts, day two meets your team, and by Friday you ship something small.\n\nSee [[VPN setup on a new laptop]] and [[Remote work]].\n",
    approve: { daysAgo: 20, by: 2 },
    editedDaysAgo: 21,
    cover: { image: "hills", y: 60 },
  },
  // Legal
  {
    path: "Legal/Acceptable use of AI tools.md",
    type: "policy",
    author: 1,
    body:
      "Which assistants may read customer data, what must stay out of prompts, and the review step for anything that leaves the company.\n",
    editedDaysAgo: 1,
  },
  {
    path: "Legal/Data retention.md",
    type: "policy",
    author: 1,
    body: "Retention periods per record class, legal holds, and the quarterly purge job the platform team runs.\n",
    editedDaysAgo: 8,
  },
  // Sales
  {
    path: "Sales/Playbook/Q1 pricing guide.md",
    type: "doc",
    author: 3,
    body: "New annual-plan discount table and a worked example for multi-year deals.\n",
    // Approved last week, edited today: What's new shows it as a Draft.
    approvedBody: "Annual-plan discount table.\n",
    approve: { daysAgo: 6, by: 3 },
    editedDaysAgo: 0.2,
    cover: { preset: "dots" },
  },
  {
    path: "Sales/Playbook/Discovery call checklist.md",
    type: "doc",
    author: 3,
    body: "Ten questions for a first call, what to write down, and when to bring in a solutions engineer.\n",
    approve: { daysAgo: 104, by: 1 },
    editedDaysAgo: 105,
  },
  // The Sales team tree (Sales › GTM Ops › Deal desk, Sales › Sales Engineering):
  // each sub-team's folder sits inside Sales, and the directory's managers say
  // who leads which (see TEAM_TREE below). Kinds feed the linked team home.
  {
    path: "Sales/GTM Ops/Deal desk/Knowledge base/Pricing approval rules.md",
    type: "policy",
    author: 9,
    body: "Who signs off on a discount, by size, and how fast. Anything past 30% goes to the deal desk lead.\n",
    approve: { daysAgo: 14, by: 9 },
    editedDaysAgo: 14,
  },
  {
    path: "Sales/GTM Ops/Deal desk/Knowledge base/Discount thresholds.md",
    type: "policy",
    author: 9,
    body: "The discount bands by plan and term, and when a band needs a second approver.\n",
    approve: { daysAgo: 23, by: 9 },
    editedDaysAgo: 23,
  },
  {
    path: "Sales/GTM Ops/Deal desk/Q4 pricing exceptions.md",
    type: "project",
    author: 9,
    props: { status: "In progress" },
    body: "Every exception granted this quarter, why, and whether it should become a rule.\n",
    editedDaysAgo: 1,
  },
  {
    path: "Sales/GTM Ops/Deal desk/Quote template refresh.md",
    type: "project",
    author: 2,
    props: { status: "Planned" },
    body: "New quote layout with the terms summary on page one.\n",
    editedDaysAgo: 3,
  },
  {
    path: "Sales/GTM Ops/Deal desk/Weekly deal review.md",
    type: "meeting",
    author: 9,
    props: { date: daysAgoDate(2), attendees: "[Fatima, Amara, Noah]" },
    body: "Three deals over threshold; one sent back for a longer term.\n",
    editedDaysAgo: 2,
  },
  {
    path: "Sales/GTM Ops/Deal desk/Exception log.md",
    type: "doc",
    author: 2,
    body: "Running log of exceptions while the Q4 review is open.\n",
    editedDaysAgo: 0.1,
  },
  {
    path: "Sales/GTM Ops/Knowledge base/Lead routing rules.md",
    type: "policy",
    author: 4,
    body: "How a new lead is routed: region first, then segment, then round robin.\n",
    approve: { daysAgo: 1, by: 4 },
    editedDaysAgo: 1,
  },
  {
    path: "Sales/GTM Ops/Forecast call.md",
    type: "meeting",
    author: 4,
    props: { date: daysAgoDate(2), attendees: "[Lena, Amara, Tomás, Kai]" },
    body: "Commit moved up; two deals slipped to next quarter.\n",
    editedDaysAgo: 2,
  },
  {
    path: "Sales/GTM Ops/Territory plan.md",
    type: "project",
    author: 4,
    props: { status: "In progress" },
    body: "Next year's territories, with the accounts that move.\n",
    editedDaysAgo: 4,
  },
  {
    path: "Sales/Sales Engineering/Knowledge base/Demo environment checklist.md",
    type: "doc",
    author: 5,
    body: "What to reset before a customer demo, and the accounts to use.\n",
    approve: { daysAgo: 9, by: 5 },
    editedDaysAgo: 9,
  },
  {
    path: "Sales/Sales Engineering/Technical review template.md",
    type: "doc",
    author: 11,
    body: "The questions we answer for every security and architecture review.\n",
    editedDaysAgo: 5,
  },
  {
    path: "Sales/Sales leadership weekly.md",
    type: "meeting",
    author: 0,
    props: { date: daysAgoDate(1), attendees: "[Lena, Tomás, Yuki]" },
    body: "Hiring plan for next quarter and the pricing review.\n",
    editedDaysAgo: 1,
  },
  // Engineering
  {
    path: "Engineering/Projects/Website redesign.md",
    type: "project",
    author: 4,
    body: "Goal: a faster, simpler marketing site by the end of the quarter. Owner: design. Status: in progress.\n",
    editedDaysAgo: 2,
    approve: { daysAgo: 1, by: 1 },
    props: { status: "In progress", due: dueIn(24) },
    cover: { image: "confetti" },
  },
  {
    path: "Engineering/Projects/Data warehouse migration.md",
    type: "project",
    author: 6,
    body: "Move reporting to the new warehouse in three waves. Wave one is done; wave two starts next sprint.\n",
    editedDaysAgo: 5,
    props: { status: "In progress", due: dueIn(45) },
    cover: { image: "harbor" },
  },
  {
    path: "Engineering/Projects/Mobile app beta.md",
    type: "project",
    author: 7,
    body: "Closed beta with 200 customers. Crash rate under 0.5% before we widen it.\n",
    editedDaysAgo: 12,
    props: { status: "Blocked", due: dueIn(10) },
  },
  {
    path: "Engineering/Projects/Single sign-on for all apps.md",
    type: "project",
    author: 5,
    body: "Every internal tool signs in through the company identity provider. Twelve apps left, four of them need a vendor upgrade first.\n",
    // Approved long ago and never touched since: past the 90-day review.
    editedDaysAgo: 120,
    approve: { daysAgo: 118, by: 1 },
    props: { status: "In progress", due: dueIn(17) },
  },
  {
    path: "Engineering/Projects/Wiki migration.md",
    type: "project",
    author: 0,
    body: "Move the old wiki's pages here, team by team, and retire the old space once each team signs off.\n",
    editedDaysAgo: 0.3,
    props: { status: "In progress", due: dueIn(60) },
  },
  {
    path: "Engineering/Projects/New hire laptop kit.md",
    type: "project",
    author: 8,
    body: "One standard laptop image, shipped before day one, with the accounts already set up.\n",
    editedDaysAgo: 6,
    props: { status: "Planned", due: dueIn(35) },
  },
  {
    path: "Engineering/Projects/Expense tool rollout.md",
    type: "project",
    author: 2,
    body: "Replace spreadsheets with the new expense tool for every team, finance first.\n",
    editedDaysAgo: 14,
    props: { status: "Planned", due: dueIn(70) },
  },
  {
    path: "Engineering/Projects/Help center rewrite.md",
    type: "project",
    author: 3,
    body: "Rewrote the top 40 help articles in plain words and retired 60 that nobody read.\n",
    editedDaysAgo: 16,
    props: { status: "Done", due: dueIn(-12) },
  },
  {
    path: "Engineering/Projects/Benefits portal refresh.md",
    type: "project",
    author: 2,
    body: "A single page for every benefit, with the enrolment deadline at the top.\n",
    editedDaysAgo: 8,
    approve: { daysAgo: 6, by: 2 },
    props: { status: "Done", due: dueIn(-6) },
  },
  // A database page: the nine project pages above as a table or a board.
  {
    path: "Engineering/Projects tracker.md",
    type: "",
    author: 4,
    body: "Everything Engineering is running this quarter. Each row is its own page.\n",
    editedDaysAgo: 3,
    database: { type: "project", view: "table", columns: ["status", "owner", "due", "tags"], group: "status", sort: "due" },
  },
  {
    path: "Engineering/Decisions/Use Postgres for search.md",
    type: "decision",
    author: 6,
    body: "We keep full-text search in Postgres instead of adding a search cluster. Revisit at ten million notes.\n",
    approve: { daysAgo: 84, by: 1 },
    editedDaysAgo: 85,
  },
  {
    path: "Engineering/Decisions/Two-week on-call cycle.md",
    type: "decision",
    author: 4,
    body:
      "The on-call rota now runs on a two-week cycle. Each engineer covers one week as primary and one week as secondary.\n",
    approvedBody: "The on-call rota runs weekly.\n",
    approve: { daysAgo: 64, by: 1 },
    editedDaysAgo: 23,
  },
  {
    path: "Engineering/Decisions/Weekly release train.md",
    type: "decision",
    author: 7,
    body: "Releases go out every Tuesday. A hotfix can skip the train with an on-call sign-off.\n",
    editedDaysAgo: 9,
  },
  // IT
  {
    path: "IT/VPN setup on a new laptop.md",
    type: "doc",
    author: 8,
    body: "Step-by-step guide with screenshots for both laptop models IT ships.\n",
    approve: { daysAgo: 1, by: 1 },
    editedDaysAgo: 1.05,
  },
  {
    path: "IT/Get a laptop.md",
    type: "doc",
    author: 8,
    body: "Order through the self-service portal. Standard models ship in two days.\n",
    editedDaysAgo: 230,
  },
  // Meetings
  {
    path: "Meetings/2026-11-17 Quarterly planning.md",
    type: "meeting",
    author: 1,
    body: "Attendees: leadership. Decisions: hire two engineers, pause the partner program. Actions: draft the hiring plan.\n",
    editedDaysAgo: 8,
  },
  {
    path: "Meetings/2026-11-20 Design review.md",
    type: "meeting",
    author: 4,
    body: "Reviewed the new navigation. Agreed to ship the collapsed sidebar first.\n",
    editedDaysAgo: 5,
  },
  {
    path: "Meetings/2026-11-24 Weekly team sync.md",
    type: "meeting",
    author: 2,
    body: "Wins, blockers and the hiring update. Next sync Monday.\n",
    editedDaysAgo: 1,
    cover: { preset: "sunrise" },
  },
  // Pages that say no type. The Meeting type asks for a date and participants, so the
  // first two are filed as meetings without anyone setting it; the third has only a date.
  {
    path: "Meetings/2026-11-25 Hiring sync.md",
    type: "",
    author: 2,
    props: { date: daysAgoDate(2), participants: "[Priya, Marcus, Diego]" },
    body: "Two offers out. The engineering role reopens next week.\n",
    editedDaysAgo: 2,
  },
  {
    path: "Meetings/2026-11-26 Vendor call.md",
    type: "",
    author: 1,
    props: { date: daysAgoDate(1), participants: "[Marcus, Amara]" },
    body: "Renewal terms agreed in principle. Legal reviews the data addendum.\n",
    editedDaysAgo: 1,
  },
  {
    path: "Meetings/Offsite notes.md",
    type: "",
    author: 4,
    props: { date: daysAgoDate(6) },
    body: "Loose notes from the offsite. Needs a tidy-up.\n",
    editedDaysAgo: 6,
  },
  // People
  { path: "People/Priya Nair.md", type: "person", author: 2, body: "Head of People. Owns HR policies and onboarding.\n", editedDaysAgo: 30 },
  { path: "People/Marcus Reed.md", type: "person", author: 1, body: "Legal and compliance lead.\n", editedDaysAgo: 30 },
  { path: "People/Diego Santos.md", type: "person", author: 3, body: "Sales lead for the west region.\n", editedDaysAgo: 30 },
];

const PRIVATE_NOTES: Array<{ name: string; body: string }> = [
  { name: "Q4 account plan", body: "Top five accounts, the renewal dates and who to call first.\n" },
  { name: "Call prep - Halden Foods", body: "Ask about the rollout timeline and who signs off on budget.\n" },
  { name: "Objection notes", body: "Price, timing and the incumbent. Answers for each.\n" },
];

/** A calendar day `days` from today (negative = past), as the desktop's date property writes it. */
function dueIn(days: number): string {
  return new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
}

/**
 * Tags and a page icon for the list column (its View menu groups by tag and
 * shows tags; rows draw the page's outline icon in its colour). Icons are
 * Lucide ids, colours the app's item colours. `relations` are the page's relationships (the
 * Properties side panel): ordinary properties whose values are links to other demo pages.
 */
interface Look {
  tags?: string[];
  icon?: string;
  color?: string;
  relations?: Record<string, string[]>;
}
const LIST_LOOK: Record<string, Look> = {
  "HR/Policies/Expense reimbursement.md": {
    tags: ["hr", "finance"],
    icon: "receipt-text",
    color: "blue",
    relations: { area: ["Benefits overview"], belongs_to: ["Budget owners"], related_to: ["Booking travel", "Company cards"] },
  },
  "HR/Policies/Remote work.md": {
    tags: ["hr"],
    icon: "laptop",
    color: "blue",
    relations: { area: ["Benefits overview"], related_to: ["Working hours", "Get a laptop"] },
  },
  "HR/Policies/Parental leave.md": {
    tags: ["hr", "benefits"],
    icon: "baby",
    color: "blue",
    relations: { area: ["Benefits overview"], related_to: ["Taking parental leave"] },
  },
  "HR/Policies/Working hours.md": { tags: ["hr"], icon: "clock", color: "blue" },
  "HR/Knowledge base/Benefits overview.md": { tags: ["hr", "benefits"], icon: "heart-handshake", color: "blue" },
  "HR/Knowledge base/How to request time off.md": { tags: ["hr"], icon: "calendar-check", color: "green" },
  "HR/Onboarding/Your first week.md": { tags: ["onboarding"], icon: "map", color: "slate" },
  "Legal/Acceptable use of AI tools.md": { tags: ["legal", "ai"], icon: "bot", color: "blue" },
  "Legal/Data retention.md": { tags: ["legal"], icon: "database", color: "blue" },
  "Sales/Playbook/Q1 pricing guide.md": { tags: ["sales", "pricing"], icon: "tag", color: "slate" },
  "Sales/Playbook/Discovery call checklist.md": { tags: ["sales"], icon: "list-checks", color: "slate" },
  "Sales/GTM Ops/Deal desk/Knowledge base/Pricing approval rules.md": { tags: ["sales", "pricing"], icon: "scale", color: "blue" },
  "Sales/GTM Ops/Deal desk/Knowledge base/Discount thresholds.md": { tags: ["sales", "pricing"], icon: "percent", color: "blue" },
  "Sales/GTM Ops/Knowledge base/Lead routing rules.md": { tags: ["sales"], icon: "route", color: "blue" },
  "Engineering/Projects/Website redesign.md": { tags: ["web"], icon: "layout-template", color: "violet" },
  "Engineering/Projects/Data warehouse migration.md": { tags: ["data"], icon: "warehouse", color: "violet" },
  "Engineering/Projects/Mobile app beta.md": { tags: ["mobile"], icon: "smartphone", color: "violet" },
  "Engineering/Projects/Single sign-on for all apps.md": { tags: ["security"], icon: "key-round", color: "violet" },
  "Engineering/Projects/Wiki migration.md": { tags: ["wiki"], icon: "book-open", color: "violet" },
  "Engineering/Projects/New hire laptop kit.md": { tags: ["it"], icon: "laptop", color: "violet" },
  "Engineering/Projects/Expense tool rollout.md": { tags: ["ops"], icon: "receipt", color: "violet" },
  "Engineering/Projects/Help center rewrite.md": { tags: ["support"], icon: "life-buoy", color: "violet" },
  "Engineering/Projects/Benefits portal refresh.md": { tags: ["hr"], icon: "heart-handshake", color: "violet" },
  "IT/VPN setup on a new laptop.md": { tags: ["it"], icon: "shield-check", color: "slate" },
  "IT/Get a laptop.md": { tags: ["it", "onboarding"], icon: "laptop", color: "slate" },
  "Meetings/2026-11-24 Weekly team sync.md": { icon: "calendar-clock", color: "amber" },
};

function frontmatter(
  type: string,
  owner: string,
  props: Record<string, string> = {},
  cover?: { value: string; y?: number },
  look?: Look,
): string {
  const lines = [...(type ? [`type: ${type}`] : []), `owner: ${owner}`, ...Object.entries(props).map(([k, v]) => `${k}: ${v}`)];
  if (look?.tags?.length) lines.push(`tags: [${look.tags.join(", ")}]`);
  // The same one-line list of links the Properties side panel and `add_relationship` write.
  for (const [key, pages] of Object.entries(look?.relations ?? {})) {
    lines.push(`${key}: [${pages.map((p) => JSON.stringify(`[[${p}]]`)).join(", ")}]`);
  }
  if (cover || look?.icon) lines.push("noam_presentation_version: 1");
  if (look?.icon) {
    lines.push(`noam_icon: lucide:${look.icon}`);
    if (look.color) lines.push(`noam_icon_color: ${look.color}`);
  }
  if (cover) {
    // The same keys and quoting the web's cover picker writes.
    lines.push(`noam_cover: ${JSON.stringify(cover.value)}`);
    if (cover.y !== undefined && cover.y !== 50) lines.push(`noam_cover_y: ${cover.y}`);
  }
  return `---\n${lines.join("\n")}\n---\n`;
}

/** Upload the demo cover images once per vault; key → stored `attachments/…` path. */
async function seedCoverImages(vaultId: string, orgId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [key, file] of Object.entries(COVER_IMAGES)) {
    const data = readFileSync(new URL(`./assets/${file}`, import.meta.url));
    const sha256 = createHash("sha256").update(data).digest("hex");
    const relPath = `attachments/cover-${sha256.slice(0, 16)}.jpg`;
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ($1, $2, $3, $4, $5, 'image/jpeg', decode($6::text, 'base64'), $7, $8)
       ON CONFLICT (vault_id, sha256) DO NOTHING`,
      [randomUUID(), vaultId, orgId, sha256, data.byteLength, data.toString("base64"), relPath, file],
    );
    const row = await pool.query<{ rel_path: string }>(
      "SELECT rel_path FROM blobs WHERE vault_id = $1 AND sha256 = $2",
      [vaultId, sha256],
    );
    out.set(key, row.rows[0]?.rel_path ?? relPath);
  }
  return out;
}

async function writeBody(docId: string, body: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, body);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}

function titleOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf("/") + 1).replace(/\.md$/, "");
}

/**
 * Seed the showcase into an existing demo org + vault. Call it after the bulk
 * notes are written and BEFORE the index backfill, then call `sweepShowcase`
 * once the index exists (the sweep compares approvals with indexed revisions).
 */
interface SeedComment {
  /** A teammate (index into the seed's users) or an agent participant by name. */
  by?: number;
  agent?: string;
  hoursAgo: number;
  body: string;
  /** Teammates mentioned by index. */
  mentions?: number[];
}

/**
 * Comment threads written straight into `comment_threads`/`comments` with
 * backdated times (the store would stamp now). Anchors are found in the note's
 * exact text with the server's own `findQuote`/`contextAround`, as MCP
 * `add_comment` does, so they place on the web like any other thread.
 */
async function seedCommentThreads(
  orgId: string,
  vaultId: string,
  docId: string,
  text: string,
  threads: Array<{ quote: string; resolved?: { by: number; hoursAgo: number }; comments: SeedComment[] }>,
  who: (i: number) => string,
  agents: ReadonlyMap<string, string>,
): Promise<void> {
  const HOUR = 3_600_000;
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);
  const humanParticipant = async (userId: string): Promise<string | null> => {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM participants WHERE organization_id = $1 AND user_id = $2 AND kind = 'human' LIMIT 1",
      [orgId, userId],
    );
    return rows[0]?.id ?? null;
  };
  const author = async (c: SeedComment) => {
    if (c.agent) return { userId: null as string | null, participantId: agents.get(c.agent) ?? null, via: "mcp" };
    const userId = who(c.by ?? 0);
    return { userId, participantId: await humanParticipant(userId), via: "web" };
  };
  for (const t of threads) {
    const hit = findQuote(text, t.quote, "", "");
    if ("error" in hit) throw new Error(`showcase comment quote ${JSON.stringify(t.quote)}: ${hit.error}`);
    const ctx = contextAround(text, hit.index, hit.index + t.quote.length);
    const first = await author(t.comments[0]);
    const threadId = randomUUID();
    const resolvedBy = t.resolved ? who(t.resolved.by) : null;
    await pool.query(
      `INSERT INTO comment_threads (id, org_id, vault_id, doc_id, quote, prefix, suffix, anchor_rel,
                                    created_by, created_participant, created_at, resolved_at, resolved_by, resolved_participant)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11, $12, $13)`,
      [
        threadId,
        orgId,
        vaultId,
        docId,
        t.quote,
        ctx.prefix,
        ctx.suffix,
        first.userId,
        first.participantId,
        at(t.comments[0].hoursAgo),
        t.resolved ? at(t.resolved.hoursAgo) : null,
        resolvedBy,
        resolvedBy ? await humanParticipant(resolvedBy) : null,
      ],
    );
    for (const c of t.comments) {
      const a = await author(c);
      await pool.query(
        `INSERT INTO comments (id, thread_id, doc_id, author_user_id, author_participant_id, via, body, mentions, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), threadId, docId, a.userId, a.participantId, a.via, c.body, (c.mentions ?? []).map(who), at(c.hoursAgo)],
      );
    }
  }
}

export async function seedShowcase(input: ShowcaseInput): Promise<ShowcaseResult> {
  const { orgId, vaultId, ownerId, userIds, names } = input;
  const who = (i: number) => userIds[i % userIds.length] ?? ownerId;
  const nameOf = (i: number) => names[i % names.length] ?? "Owner";

  // --- folders (parents first), reusing any the bulk seed already made ----
  const folderId = new Map<string, string>();
  const ensureFolder = async (path: string): Promise<string> => {
    const known = folderId.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? null : await ensureFolder(path.slice(0, slash));
    const existing = await pool.query<{ id: string }>(
      "SELECT id FROM folders WHERE vault_id = $1 AND lower(path) = lower($2)",
      [vaultId, path],
    );
    let id = existing.rows[0]?.id;
    if (!id) {
      id = randomUUID();
      await pool.query(
        "INSERT INTO folders (id, vault_id, parent_id, name, path, created_by) VALUES ($1,$2,$3,$4,$5,$6)",
        [id, vaultId, parent, path.slice(slash + 1), path, ownerId],
      );
    }
    folderId.set(path, id);
    return id;
  };

  // --- notes ---------------------------------------------------------------
  const docIdByPath = new Map<string, string>();
  // The exact text written for each showcase note (comment anchors are found in it).
  const liveByPath = new Map<string, string>();
  const now = Date.now();
  const coverImages = await seedCoverImages(vaultId, orgId);
  const coverOf = (n: Planned): { value: string; y?: number } | undefined => {
    if (!n.cover) return undefined;
    if ("preset" in n.cover) return { value: `preset:${n.cover.preset}` };
    const path = coverImages.get(n.cover.image);
    return path ? { value: path, y: n.cover.y } : undefined;
  };
  for (const n of PLAN) {
    // A bulk vault (DEMO_SOURCE_VAULT) may already hold this path; keep the imported note.
    const taken = await pool.query(
      "SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL",
      [vaultId, n.path],
    );
    if (taken.rowCount) continue;
    const dir = n.path.slice(0, n.path.lastIndexOf("/"));
    const fid = await ensureFolder(dir);
    const docId = randomUUID();
    const edited = new Date(now - (n.editedDaysAgo ?? 0) * DAY);
    const created = new Date(edited.getTime() - 3 * DAY);
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at, last_edited_at,
                          last_edited_by)
       VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $6)`,
      [docId, vaultId, fid, titleOf(n.path), n.path, who(n.author), created, edited],
    );
    const head = frontmatter(n.type, nameOf(n.author), n.props, coverOf(n), LIST_LOOK[n.path]);
    const live = n.database ? databaseText(n.database, n.body) : head + n.body;
    await writeBody(docId, live);
    liveByPath.set(n.path, live);
    if (n.approve) {
      const content = n.approvedBody ? head + n.approvedBody : live;
      const { id } = await recordApproval({ docId, vaultId, content, approvedBy: who(n.approve.by) });
      await pool.query("UPDATE note_approvals SET approved_at = $2 WHERE id = $1", [
        id,
        new Date(now - n.approve.daysAgo * DAY),
      ]);
    }
    docIdByPath.set(n.path, docId);
  }

  // --- teams: one group per area, granted on its folder ---------------------
  await ensureFeatureDefaults(orgId);
  const groupIdByTeam = new Map<string, string>();
  for (const [i, t] of TEAM_FOLDERS.entries()) {
    const gid = await seedGroup(orgId, t.team, "group");
    groupIdByTeam.set(t.team, gid);
    await pool.query("INSERT INTO feature_group_presets (org_id, group_id, preset_id) VALUES ($1, $2, $3)", [
      orgId,
      gid,
      t.preset,
    ]);
    // The owner sits in HR and Sales, so "My teams" and the member-first order show.
    if (t.team === "HR" || t.team === "Sales") await seedGroupMember(gid, ownerId);
    for (let k = 1; k <= 3; k++) await seedGroupMember(gid, who(i * 3 + k));
    await seedGroupShare(orgId, "folder", await ensureFolder(t.folder), gid, t.permission);
  }
  // --- the Sales team's knowledge base (kbShowcase.ts) --------------------------
  const salesGroupId = groupIdByTeam.get("Sales");
  if (salesGroupId) {
    const kbIds = await seedKnowledgeBase({ orgId, vaultId, ownerId, salesGroupId, who, ensureFolder, writeBody });
    for (const [p, id] of kbIds) docIdByPath.set(p, id);
  }
  // --- the company's knowledge base: HR, Finance, IT & Security (kbShowcase.ts) --
  for (const [p, id] of await seedCompanyKnowledgeBase({ orgId, vaultId, ownerId, who, ensureFolder, writeBody })) docIdByPath.set(p, id);
  // --- departments, as an identity provider would sync them over SCIM ------------
  // Every teammate in at most one department (the server's rule); each carries an
  // `external_id`, which is what marks it "Provisioned from your identity provider".
  // People holds the HR folder and one onboarding note, and has a steward.
  const departments: Array<{ name: string; members: number[]; steward?: number }> = [
    { name: "People", members: [1, 2, 3], steward: 1 },
    { name: "Revenue", members: [4, 5, 6, 7] },
    { name: "Product", members: [8, 9, 10, 11, 12] },
    { name: "Operations", members: [13] },
  ];
  for (const d of departments) {
    const gid = await seedGroup(orgId, d.name, "department");
    await pool.query("UPDATE groups SET external_id = $2 WHERE id = $1", [gid, `idp-${d.name.toLowerCase()}`]);
    const ids = [...new Set(d.members.map(who))].filter((u) => u !== ownerId);
    for (const u of ids) await seedGroupMember(gid, u);
    if (d.steward !== undefined && ids.includes(who(d.steward))) {
      await pool.query("INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)", [gid, orgId, who(d.steward)]);
    }
    if (d.name === "People") {
      await seedGroupShare(orgId, "folder", await ensureFolder("HR"), gid, "edit");
      // People's knowledge base, left at its default settings (its steward is
      // its lead and so its default reviewer); one page carries its own rule.
      await pool.query(
        "INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id, created_by) VALUES ($1, $2, $3, $4, $5)",
        [await ensureFolder("HR/Knowledge base"), orgId, vaultId, gid, ownerId],
      );
      const benefits = docIdByPath.get("HR/Knowledge base/Benefits overview.md");
      if (benefits) {
        await pool.query(
          `INSERT INTO page_verification (doc_id, org_id, mode, review_interval_days, verifiers, updated_by)
           VALUES ($1, $2, 'approval', 90, '[]'::jsonb, $3)`,
          [benefits, orgId, ownerId],
        );
      }
      const onboarding = docIdByPath.get("HR/Onboarding/Your first week.md");
      if (onboarding) await seedGroupShare(orgId, "file", onboarding, gid, "view");
    }
  }
  // --- the team tree, from the directory ------------------------------------
  // Sales has teams inside it: GTM Ops (with Deal desk inside that) and Sales
  // Engineering. Nobody types that in: each person's manager arrives from the
  // identity provider (SCIM `manager`, kept on `scim_users.manager_ref`), and
  // the server works out who leads each team and which team it is part of
  // (src/groups/tree.ts). The managers are chosen so they lead nothing else here.
  const TEAM_TREE: Array<{ team: string; folder: string; members: number[] }> = [
    { team: "GTM Ops", folder: "Sales/GTM Ops", members: [4, 9] },
    { team: "Deal desk", folder: "Sales/GTM Ops/Deal desk", members: [9, 2] },
    { team: "Sales Engineering", folder: "Sales/Sales Engineering", members: [5, 11] },
  ];
  for (const t of TEAM_TREE) {
    const gid = await seedGroup(orgId, t.team, "group");
    groupIdByTeam.set(t.team, gid);
    for (const m of t.members) await seedGroupMember(gid, who(m));
    await seedGroupShare(orgId, "folder", await ensureFolder(t.folder), gid, "edit");
  }
  // Each of those teams keeps its trusted pages in its own knowledge base
  // (migration 046), which is what its home's Knowledge base section lists.
  for (const t of TEAM_TREE) {
    const kb = await ensureFolder(`${t.folder}/Knowledge base`);
    await pool.query(
      `INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id, created_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (folder_id) DO NOTHING`,
      [kb, orgId, vaultId, groupIdByTeam.get(t.team), ownerId],
    );
  }
  // Who reports to whom (index → manager index): Lena and Tomás to the owner,
  // Amara (Deal desk's lead) to Lena, Priya and Kai to their team leads.
  const MANAGERS: Array<[number, number]> = [
    [4, 0],
    [5, 0],
    [9, 4],
    [2, 9],
    [11, 5],
  ];
  const directory = new Set(MANAGERS.flat());
  for (const i of directory) {
    const u = who(i);
    const { rows } = await pool.query<{ email: string }>('SELECT email FROM "user" WHERE id = $1', [u]);
    await pool.query(
      `INSERT INTO scim_users (org_id, user_id, user_name, external_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [orgId, u, rows[0]?.email ?? u, `idp-user-${i}`],
    );
  }
  for (const [i, m] of MANAGERS) {
    await pool.query("UPDATE scim_users SET manager_ref = $3 WHERE org_id = $1 AND user_id = $2", [orgId, who(i), `idp-user-${m}`]);
  }

  // The identity provider's SCIM token, last used a few minutes ago. The
  // plaintext is thrown away: nothing can sync with it, it only shows the state.
  const scim = await mintScimToken(orgId, ownerId, "Identity provider");
  await pool.query("UPDATE scim_tokens SET last_used_at = now() - interval '4 minutes' WHERE id = $1", [scim.id]);
  // Sign-ins spread over the past weeks, so Members' "Last active" reads like a
  // real team rather than everyone "Active now" from the seed's own sign-ups.
  const lastSeenHours = [2, 4, 26, 30, 75, 190, 340, 5, 50, 120, 9, 400, 600, 14];
  for (const [i, u] of userIds.entries()) {
    if (u === ownerId) continue;
    await pool.query(`UPDATE session SET "updatedAt" = now() - make_interval(hours => $2) WHERE "userId" = $1`, [
      u,
      lastSeenHours[i % lastSeenHours.length],
    ]);
  }
  // One invitation still waiting to be accepted.
  await pool.query(
    `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
     VALUES ($1, $2, 'new.hire@example.com', 'member', 'pending', now() + interval '40 hours', $3)`,
    [randomUUID(), orgId, ownerId],
  );

  // Two people with a personal exception to their team's preset.
  for (const [user, feature] of [
    [who(4), "graph_view"],
    [who(7), "markdown_source_view"],
  ] as const) {
    await pool.query(
      "INSERT INTO feature_user_overrides (org_id, user_id, feature, enabled) VALUES ($1, $2, $3, true)",
      [orgId, user, feature],
    );
  }

  // --- factories --------------------------------------------------------------
  const factoryOut = await ensureFolder("Factory drafts");
  for (const f of [
    { name: "Policy draft", status: "active" },
    { name: "Weekly digest", status: "active" },
  ]) {
    await pool.query(
      `INSERT INTO factories (id, organization_id, vault_id, name, owner_user_id, status, output_folder_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $5)`,
      [randomUUID(), orgId, vaultId, f.name, ownerId, f.status, factoryOut],
    );
  }

  // --- agents -------------------------------------------------------------------
  const agentIdByName = new Map<string, string>();
  for (const a of [
    { name: "Docs steward", color: "#2981fb", harness: "claude-code" },
    { name: "Sales researcher", color: "#982f93", harness: "custom" },
  ]) {
    await pool.query(
      `INSERT INTO participants (id, organization_id, kind, user_id, display_name, color, harness, created_by)
       VALUES ($1, $2, 'agent', NULL, $3, $4, $5, $6)`,
      [randomUUID(), orgId, a.name, a.color, a.harness, ownerId],
    );
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM participants WHERE organization_id = $1 AND kind = 'agent' AND display_name = $2 ORDER BY created_at DESC LIMIT 1",
      [orgId, a.name],
    );
    if (rows[0]) agentIdByName.set(a.name, rows[0].id);
  }

  // --- connected sources (an uploaded export: nothing reaches the network) -----
  for (const s of [
    { name: "Help center", folder: "Sources/Help center", minutesAgo: 5 },
    { name: "Release notes", folder: "Sources/Release notes", minutesAgo: 5 },
  ]) {
    await pool.query(
      `INSERT INTO sources (id, org_id, vault_id, target_folder_id, provider, name, created_by,
                            last_run_at, last_run_status)
       VALUES ($1, $2, $3, $4, 'confluence_export', $5, $6, $7, 'succeeded')`,
      [randomUUID(), orgId, vaultId, await ensureFolder(s.folder), s.name, ownerId, new Date(now - s.minutesAgo * 60_000)],
    );
  }

  // --- the owner's private My notes ---------------------------------------------
  const space = await ensurePersonalSpace(vaultId, orgId, ownerId);
  if (space.ok) {
    const spacePath = space.path;
    for (const p of PRIVATE_NOTES) {
      const rel = `${spacePath}/${p.name}.md`;
      const docId = randomUUID();
      await pool.query(
        `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $1, $6, now() - interval '6 days')`,
        [docId, vaultId, space.folderId, p.name, rel, ownerId],
      );
      await writeBody(docId, p.body);
      docIdByPath.set(rel, docId);
    }
  }

  // --- governance: rules that the backdated notes above break -------------------
  await pool.query(
    `INSERT INTO governance_policies
       (org_id, review_interval_days, stale_after_no_edit_days, approval_drift_days, feed_recipients)
     VALUES ($1, 90, 180, 14, ARRAY['note_owner', 'admins'])
     ON CONFLICT (org_id) DO UPDATE SET review_interval_days = 90, stale_after_no_edit_days = 180,
       approval_drift_days = 14, feed_recipients = ARRAY['note_owner', 'admins']`,
    [orgId],
  );
  // AI / MCP reads of a stale note get its approved text. (The never-approved
  // flag stays off: every note is under the vault's review rule, so it would
  // flag the whole bulk vault.)
  await pool.query("UPDATE governance_policies SET ai_stale_mode = 'approved_text_flag' WHERE org_id = $1", [orgId]);

  // HR and Legal are managed spaces owned by their team: their content may not
  // leave company control (public links, unapproved models and tools).
  for (const team of ["HR", "Legal"]) {
    await pool.query(
      "INSERT INTO managed_folders (folder_id, org_id, owner_group_id, created_by) VALUES ($1, $2, $3, $4)",
      [await ensureFolder(team), orgId, groupIdByTeam.get(team) ?? null, ownerId],
    );
  }

  // The egress allowlist (made-up model and tool names), narrowed in the two
  // managed spaces to the large assistant and no tools.
  for (const [kind, name] of [
    ["model", "assistant-large"],
    ["model", "assistant-small"],
    ["model", "summarizer-v2"],
    ["tool", "web-search"],
    ["tool", "ticket-export"],
  ] as const) {
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name, created_by) VALUES ($1, $2, $3, $4)", [orgId, kind, name, ownerId]);
  }
  await pool.query(
    "UPDATE managed_folders SET allowed_models = ARRAY['assistant-large'], allowed_tools = ARRAY[]::text[] WHERE org_id = $1",
    [orgId],
  );

  // Two service identities, one token each. The plaintext is thrown away: the
  // demo only needs the rows the Service identities page lists.
  const handbookBot = await createServiceIdentity({
    organizationId: orgId,
    createdBy: ownerId,
    name: "Handbook bot",
    maxPermission: "view",
    folderIds: [await ensureFolder("HR")],
  });
  const hbToken = await mintServiceToken({ organizationId: orgId, identityId: handbookBot.id, createdBy: ownerId, model: "assistant-large" });
  await pool.query(
    "UPDATE service_tokens SET created_at = now() - interval '9 days', last_used_at = now() - interval '12 minutes', use_count = 214 WHERE id = $1",
    [hbToken.row.id],
  );
  const releaseAgent = await createServiceIdentity({
    organizationId: orgId,
    createdBy: ownerId,
    name: "Release notes agent",
    maxPermission: "edit",
    groupId: groupIdByTeam.get("Engineering") ?? null,
  });
  // An Access-panel grant to Handbook bot's agent on one note, which the page
  // lists under Can reach beside the folder it is scoped to.
  const laptopDoc = docIdByPath.get("IT/Get a laptop.md");
  if (laptopDoc) {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, 'file', $3, 'agent', $4, 'view', $5)`,
      [randomUUID(), orgId, laptopDoc, handbookBot.participantId, ownerId],
    );
  }
  const raToken = await mintServiceToken({
    organizationId: orgId,
    identityId: releaseAgent.id,
    createdBy: ownerId,
    model: "assistant-small",
    tool: "web-search",
  });
  await pool.query(
    "UPDATE service_tokens SET created_at = now() - interval '20 days', last_used_at = now() - interval '2 days', use_count = 31 WHERE id = $1",
    [raToken.row.id],
  );

  // A few refusals in the egress log (backdated), so the log and "Recent
  // refusals" have something to show. Oldest first, so ids follow time too.
  const hrFolder = await ensureFolder("HR");
  const legalFolder = await ensureFolder("Legal");
  const hrDoc = docIdByPath.get("HR/Policies/Parental leave.md");
  const legalDoc = docIdByPath.get("Legal/Acceptable use of AI tools.md");
  const refusals: Array<[string, string, string, string, string | null, string | null, string, string, string | null]> = [
    // at, actor_kind, actor_id, action, token_id, participant_id, destination, reason, doc
    ["3 days", "user", who(6), "export", null, null, "export", "managed_space_no_export", legalDoc ?? null],
    ["1 day", "service", handbookBot.id, "read", hbToken.row.id, handbookBot.participantId, "model:assistant-xl", "model_not_approved", hrDoc ?? null],
    ["2 hours", "user", who(4), "public_link", null, null, "public_link", "managed_space_no_public_link", hrDoc ?? null],
  ];
  for (const [ago, kind, actor, action, tokenId, participantId, dest, reason, doc] of refusals) {
    await pool.query(
      `INSERT INTO egress_audit (org_id, at, actor_kind, actor_id, token_id, participant_id, action, destination,
                                 doc_ids, managed_folder_ids, outcome, reason)
       VALUES ($1, now() - $2::interval, $3, $4, $5, $6, $7, $8, $9, $10, 'refused', $11)`,
      [orgId, ago, kind, actor, tokenId, participantId, action, dest, doc ? [doc] : [], [dest === "export" ? legalFolder : hrFolder], reason],
    );
  }

  // Folder rules: the closest one wins. Meetings are exempt.
  for (const r of [
    { folder: "HR/Policies", days: 90 as number | null, team: "HR" as string | null },
    { folder: "Legal", days: 60, team: "Legal" },
    { folder: "Sales/Playbook", days: 90, team: null },
    { folder: "Meetings", days: null, team: null },
  ]) {
    const gid = r.team ? (groupIdByTeam.get(r.team) ?? null) : null;
    await pool.query(
      `INSERT INTO governance_folder_rules (folder_id, org_id, review_interval_days, reviewer_kind, reviewer_group_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [await ensureFolder(r.folder), orgId, r.days, gid ? "group" : "owner", gid],
    );
  }

  // Type rules: policies are approved on every edit, decisions re-confirmed every 90 days.
  await pool.query(
    `INSERT INTO governance_type_rules (org_id, type_value, mode, review_interval_days, verifiers)
     VALUES ($1, 'policy', 'approval', NULL, $2), ($1, 'decision', 'recurring', 90, '[]')`,
    [orgId, JSON.stringify(groupIdByTeam.has("HR") ? [{ kind: "group", id: groupIdByTeam.get("HR") }] : [])],
  );

  // The note Share popover (web, option B): the managed HR policy is shared by
  // name with one person outside HR, by the note's author, so its People tab
  // shows a group, a department, the owner, the admins and a "Shared by" row.
  const remoteWork = docIdByPath.get("HR/Policies/Remote work.md");
  if (remoteWork) {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, 'file', $3, 'user', $4, 'view', $5)`,
      [randomUUID(), orgId, remoteWork, who(9), who(2)],
    );
  }
  // Inline comments (web Comments panel, option B) on the HR "Remote work"
  // policy: an open thread with a reply and an @mention, an agent's comment
  // over MCP with a person's reply, and a resolved thread.
  const remoteText = liveByPath.get("HR/Policies/Remote work.md");
  if (remoteWork && remoteText) {
    await seedCommentThreads(orgId, vaultId, remoteWork, remoteText, [
      {
        quote: "11:00 to 15:00 in your own time zone",
        comments: [
          { by: 1, hoursAgo: 2, body: "Does this hold for the Sydney team? 11 to 3 there barely overlaps with London." },
          {
            by: 2,
            hoursAgo: 1,
            body: "Good catch. I'll add a line for teams more than 8 hours apart. @Marcus Reed can you check the wording after?",
            mentions: [1],
          },
        ],
      },
      {
        quote: "$600 a year",
        comments: [
          {
            agent: "Docs steward",
            hoursAgo: 0.6,
            body: "[[Expense reimbursement]] lists home-office equipment at $600 a year too, but its approved version is older. Worth checking the two pages still agree.",
          },
          { by: 9, hoursAgo: 0.35, body: "They agree now. Finance moved it to $600 in October, I'll get the other page re-approved." },
        ],
      },
      {
        quote: "five working days",
        resolved: { by: 2, hoursAgo: 46 },
        comments: [
          { by: 4, hoursAgo: 96, body: "Is it five or ten? Onboarding says ten." },
          { by: 2, hoursAgo: 47, body: "Five. Onboarding is fixed now." },
        ],
      },
    ], who, agentIdByName);
  }

  // --- the Inbox (picked option A) ------------------------------------------------
  // "To sort": new pages with no type, one the owner wrote and two their agents
  // dropped in over MCP. The first has a date, so it looks like a Meeting; the
  // agents' pages carry a tag that names a type. (The owner's My notes pages
  // above have no type either and wait there with no suggestion.)
  const inboxPages: Array<{ path: string; minutesAgo: number; agent?: string; head: string; body: string }> = [
    {
      path: "Sales/Call notes - Northwind renewal.md",
      minutesAgo: 10,
      head: `---\ndate: ${daysAgoDate(0)}\n---\n`,
      body: "Rollout timeline and who signs off on budget. Next call Dec 3.\n",
    },
    {
      path: "Sales/Competitor teardown - Vantor.md",
      minutesAgo: 62,
      agent: "Sales researcher",
      head: "---\ntags: [doc, competitors]\n---\n",
      body: "Pricing page, packaging and the three objections reps hear most.\n",
    },
    {
      path: "Engineering/Weekly digest W48.md",
      minutesAgo: 190,
      agent: "Docs steward",
      head: "---\ntags: [doc]\n---\n",
      body: "What changed in projects and decisions this week, one line each.\n",
    },
  ];
  for (const p of inboxPages) {
    const docId = randomUUID();
    const at = new Date(now - p.minutesAgo * 60_000);
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_participant, created_at,
                          last_edited_at, last_edited_by)
       VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $8, $6)`,
      [docId, vaultId, await ensureFolder(p.path.slice(0, p.path.lastIndexOf("/"))), titleOf(p.path), p.path, ownerId, p.agent ? (agentIdByName.get(p.agent) ?? null) : null, at],
    );
    await writeBody(docId, p.head + p.body);
    docIdByPath.set(p.path, docId);
  }
  // "To approve": two policies a teammate sent for approval, waiting on the owner.
  for (const r of [
    { path: "HR/Policies/Expense reimbursement.md", by: 2, hoursAgo: 2, message: "New meal limit and the home-office line." },
    { path: "Legal/Acceptable use of AI tools.md", by: 1, hoursAgo: 5, message: "New section on customer data in prompts." },
  ]) {
    const docId = docIdByPath.get(r.path);
    const live = liveByPath.get(r.path);
    if (!docId || live === undefined) continue;
    await pool.query(
      `INSERT INTO note_lifecycle (doc_id, org_id, state, revision, message, set_by, set_at)
       VALUES ($1, $2, 'in_review', $3, $4, $5, $6)
       ON CONFLICT (doc_id) DO NOTHING`,
      [docId, orgId, createHash("sha256").update(live, "utf8").digest("hex"), r.message, who(r.by), new Date(now - r.hoursAgo * 3_600_000)],
    );
  }

  // The owner's starred notes (sidebar pins). The order saved is the one the
  // sidebar draws, so starring did not reshuffle it.
  const starred = ["HR/Policies/Remote work.md", "Sales/Playbook/Q1 pricing guide.md", "IT/Get a laptop.md"]
    .map((p) => docIdByPath.get(p))
    .filter((id): id is string => !!id)
    .map((id) => ({ kind: "note", id }));
  const drawn = ["inbox", "all_notes", "teams", "factories", "agents", "sources", "types", "folders", "archive", "my_notes", "views"];
  await pool.query(
    `INSERT INTO sidebar_prefs (org_id, user_id, prefs) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()`,
    [orgId, ownerId, JSON.stringify({ order: drawn, hidden: [], pinned: starred })],
  );

  // The owner's saved filters (the sidebar's Filters group). "Team is" names the
  // team a list row shows for an HR policy, so the filter and the rows agree, and
  // the status is the one the seed's HR policies are in (they have gone stale).
  const hrPolicy = docIdByPath.get("HR/Policies/Remote work.md");
  const hrTeam = hrPolicy ? (await noteTeams(orgId, [hrPolicy])).get(hrPolicy) : undefined;
  await createFilter(vaultId, ownerId, "HR policies to review", [
    { field: "type", op: "is", value: "policy" },
    ...(hrTeam ? [{ field: "team" as const, op: "is" as const, value: hrTeam.id }] : []),
    { field: "status", op: "is", value: "stale" },
  ]);
  await createFilter(vaultId, ownerId, "My drafts", [
    { field: "owner", op: "is", value: "me" },
    { field: "status", op: "is", value: "draft" },
  ]);
  await createFilter(vaultId, ownerId, "Meetings this month", [
    { field: "type", op: "is", value: "meeting" },
    { field: "updated", op: "within", value: "30d" },
  ]);

  // One type set up as its properties (the type window's own example): a page with a
  // date and participants is a meeting, whether or not it says so.
  await saveTypeDef(vaultId, ownerId, "Meeting", [
    { key: "date", kind: "date", required: true },
    { key: "participants", kind: "people", required: true },
    { key: "Related to", kind: "pages", required: false },
    { key: "tags", kind: "tags", required: false },
  ]);

  // Page views and helpful votes for the Activity tab and Settings › Usage.
  await seedAnalyticsShowcase({ vaultId, userIds: [ownerId, ...userIds], docIdByPath });

  // Server health, problems and admin changes for Settings › System.
  if (input.system !== false) await seedSystemShowcase({ orgId, ownerId, userIds, names });

  return { docIdByPath };
}
