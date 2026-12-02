/**
 * The retrieval gold set (issue #199): questions over the demo workspace
 * (`scripts/demo/showcase.ts` + the company knowledge base under
 * `scripts/demo/kb/company/`), each naming the page(s) that answer it.
 *
 * Pages are named by vault path, never by id: ids are minted per seed. The
 * test checks every entry against the seeded workspace before it measures
 * anything (the page exists, the asker can read it, the answer text is in
 * the text the entry says it is in, the heading exists), so an edit to the
 * demo content that breaks a question fails loudly instead of quietly
 * lowering a metric.
 *
 * Every gold question is asked by {@link GOLD_ASKER}, an ordinary member.
 * Pages that member reads only as published (the People, Deal desk and
 * Sales Engineering knowledge bases, whose drafts the `team` default keeps
 * to their teams) are left out: published-only reach (#202) is a permission
 * question, measured separately below and in `tests/hybrid-search.test.ts`.
 */

export type GoldKind = "exact" | "paraphrase" | "multi" | "linked" | "approved" | "followup";

/**
 * One thing the answer must say, and the pages that say it (any one of them
 * will do: the same fact can live on several pages).
 */
export interface GoldFact {
  /** Vault paths of the pages that hold this fact. */
  pages: string[];
  /** Text that states it (case-insensitive substring; any one alternative counts). */
  answer: string[];
}

export interface GoldQuestion {
  id: string;
  kind: GoldKind;
  /** What the person types: a short query for `exact`, a question otherwise. */
  question: string;
  /**
   * What a full answer needs: one fact for most questions, one per page for
   * `multi`, whose facts never all sit on one page (the test checks every note).
   * Recall and citation support are the share of these facts covered.
   */
  facts: GoldFact[];
  /** Which reading of the page holds the answer: the live text, or the approved one. */
  answerIn: "live" | "approved";
  /**
   * For `approved`: text only the live draft has. The Ask must answer from the
   * approved text, so a source it sends for this page must hold none of it.
   */
  draftOnly?: string[];
  /** The heading of the section that answers it, where there is one. */
  section?: string;
  /** For `linked`: the page the question starts from, which links to the answer. */
  via?: string;
  /** For `followup`: the conversation so far, which the question leans on. */
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

/** Every page a question names, across its facts. */
export const goldPages = (q: GoldQuestion): string[] => [...new Set(q.facts.flatMap((f) => f.pages))];

/** Seed index of the member who asks every gold question (Lena Kowalski, Sales). */
export const GOLD_ASKER = 4;

const KB = "Knowledge base";
const SKB = "Sales/Knowledge base";

export const GOLD: GoldQuestion[] = [
  // ── exact words: what someone types into a search box ─────────────────────
  { id: "E01", kind: "exact", question: "home-office stipend", facts: [{ pages: ["HR/Policies/Remote work.md"], answer: ["$600 a year"] }], answerIn: "live", section: "Home-office stipend" },
  { id: "E02", kind: "exact", question: "referral bonus hard-to-fill roles", facts: [{ pages: [`${KB}/HR/Referral bonus.md`], answer: ["$4,000"] }], answerIn: "live", section: "How much" },
  { id: "E03", kind: "exact", question: "company card monthly limit", facts: [{ pages: [`${KB}/Finance/Company cards.md`], answer: ["$3,000"] }], answerIn: "live", section: "Who gets one" },
  { id: "E04", kind: "exact", question: "signing authority vice president", facts: [{ pages: [`${KB}/Finance/Signing authority.md`], answer: ["$250,000"] }], answerIn: "live" },
  { id: "E05", kind: "exact", question: "public holidays Riverside office", facts: [{ pages: [`${KB}/HR/Public holidays.md`], answer: ["Riverside | 11"] }], answerIn: "live", section: "This year's office lists" },
  { id: "E06", kind: "exact", question: "weekly release train Tuesday", facts: [{ pages: ["Engineering/Decisions/Weekly release train.md"], answer: ["every Tuesday"] }], answerIn: "live" },
  { id: "E07", kind: "exact", question: "data warehouse migration wave two", facts: [{ pages: ["Engineering/Projects/Data warehouse migration.md"], answer: ["wave two starts next sprint"] }], answerIn: "live" },
  { id: "E08", kind: "exact", question: "mobile app beta crash rate", facts: [{ pages: ["Engineering/Projects/Mobile app beta.md"], answer: ["0.5%"] }], answerIn: "live" },
  { id: "E09", kind: "exact", question: "lead routing round robin", facts: [{ pages: ["Sales/GTM Ops/Knowledge base/Lead routing rules.md"], answer: ["round robin"] }], answerIn: "live" },
  { id: "E10", kind: "exact", question: "month-end close accruals", facts: [{ pages: [`${KB}/Finance/Month-end close calendar.md`], answer: ["Accruals from budget owners"] }], answerIn: "live" },
  { id: "E11", kind: "exact", question: "Fjord room seats", facts: [{ pages: [`${KB}/Onboarding/Office guide.md`], answer: ["Fjord | 12"] }], answerIn: "live", section: "Rooms" },
  { id: "E12", kind: "exact", question: "Postgres for search", facts: [{ pages: ["Engineering/Decisions/Use Postgres for search.md"], answer: ["ten million notes"] }], answerIn: "live" },
  { id: "E13", kind: "exact", question: "ARR", facts: [{ pages: [`${KB}/Onboarding/Company glossary.md`], answer: ["Annual recurring revenue"] }], answerIn: "live" },

  // ── paraphrases: the page says it in other words ──────────────────────────
  { id: "P01", kind: "paraphrase", question: "Do I get extra PTO for national holidays?", facts: [{ pages: [`${KB}/HR/Public holidays.md`], answer: ["on top of your yearly leave"] }], answerIn: "live" },
  { id: "P02", kind: "paraphrase", question: "How much paid maternity leave do new mothers get?", facts: [{ pages: [`${KB}/HR/Taking parental leave.md`, "HR/Policies/Parental leave.md"], answer: ["16 weeks", "Sixteen weeks"] }], answerIn: "live" },
  { id: "P03", kind: "paraphrase", question: "What should I do if I'm unwell and can't come in?", facts: [{ pages: [`${KB}/HR/Sick days.md`], answer: ["Tell your manager before your first meeting"] }], answerIn: "live", section: "What to do" },
  { id: "P04", kind: "paraphrase", question: "What is the daily food allowance on a business trip?", facts: [{ pages: [`${KB}/Finance/Booking travel.md`, `${KB}/Finance/Filing an expense claim.md`, "HR/Policies/Expense reimbursement.md"], answer: ["$75"] }], answerIn: "live" },
  { id: "P05", kind: "paraphrase", question: "Is there a reward for recommending a friend we end up hiring?", facts: [{ pages: [`${KB}/HR/Referral bonus.md`], answer: ["$2,000"] }], answerIn: "live" },
  { id: "P06", kind: "paraphrase", question: "I misplaced my work computer, what now?", facts: [{ pages: [`${KB}/IT & Security/Lost or stolen devices.md`], answer: ["tell IT within the hour"] }], answerIn: "live" },
  { id: "P07", kind: "paraphrase", question: "Do we require two-factor authentication?", facts: [{ pages: [`${KB}/IT & Security/Passwords and sign-in.md`], answer: ["two-step sign-in"] }], answerIn: "live", section: "What we ask" },
  { id: "P08", kind: "paraphrase", question: "Am I allowed to use chatbots for writing code?", facts: [{ pages: [`${KB}/IT & Security/AI tools you can use.md`, "Legal/Acceptable use of AI tools.md"], answer: ["Coding assistant"] }], answerIn: "live", section: "Approved tools" },
  { id: "P09", kind: "paraphrase", question: "When do appraisals happen each year?", facts: [{ pages: [`${KB}/HR/Performance reviews.md`], answer: ["May and November"] }], answerIn: "live" },
  { id: "P10", kind: "paraphrase", question: "How much can I spend on training courses and conferences?", facts: [{ pages: [`${KB}/HR/Learning budget.md`], answer: ["$1,500", "$2,000"] }], answerIn: "live" },
  { id: "P11", kind: "paraphrase", question: "What is the most I can pay for a hotel room per night?", facts: [{ pages: [`${KB}/Finance/Booking travel.md`], answer: ["$220 a night"] }], answerIn: "live", section: "What to book" },
  { id: "P12", kind: "paraphrase", question: "How long are server logs retained?", facts: [{ pages: [`${KB}/IT & Security/How long we keep data.md`], answer: ["13 months"] }], answerIn: "live" },
  { id: "P13", kind: "paraphrase", question: "How much notice do I give when I resign?", facts: [{ pages: [`${KB}/HR/Leaving the company.md`], answer: ["notice in your contract"] }], answerIn: "live", section: "Notice" },
  { id: "P14", kind: "paraphrase", question: "Who signs off on a new SaaS subscription?", facts: [{ pages: [`${KB}/Finance/Buying software and services.md`], answer: ["budget owner"] }], answerIn: "live", section: "Who decides" },
  { id: "P15", kind: "paraphrase", question: "Is food provided at the office?", facts: [{ pages: [`${KB}/Onboarding/Office guide.md`], answer: ["Lunch is on the company every Friday"] }], answerIn: "live" },
  { id: "P16", kind: "paraphrase", question: "When do vendors get paid?", facts: [{ pages: [`${KB}/Finance/Invoices and payment terms.md`], answer: ["30 days after a correct invoice"] }], answerIn: "live", section: "Paying suppliers" },

  // ── multi-page: the answer needs every page ───────────────────────────────
  { id: "M01", kind: "multi", question: "How do I book a flight, and what is the monthly limit on a standard company card?", facts: [{ pages: [`${KB}/Finance/Booking travel.md`], answer: ["Book through the travel tool"] }, { pages: [`${KB}/Finance/Company cards.md`], answer: ["| Standard | $3,000 |"] }], answerIn: "live" },
  { id: "M02", kind: "multi", question: "How many days a year can I work from abroad, and by which working day must last month's expenses be in?", facts: [{ pages: [`${KB}/HR/Working from home.md`], answer: ["Up to 20 days a year"] }, { pages: [`${KB}/Finance/Month-end close calendar.md`], answer: ["Day 2 | Every expense for last month"] }], answerIn: "live" },
  { id: "M03", kind: "multi", question: "Who approves a discount over 20%, and who do I escalate to after four working days?", facts: [{ pages: [`${SKB}/Approvals/Approval contacts.md`, `${SKB}/Pricing/Pricing approval rules.md`, `${SKB}/Pricing/Discount thresholds.md`], answer: ["| Over 20% | Deal desk", "| Over 20% discount | Deal desk"] }, { pages: [`${SKB}/Approvals/Escalation path.md`], answer: ["| 4 working days | The VP of Sales |"] }], answerIn: "live" },
  { id: "M04", kind: "multi", question: "Where do I order a laptop and how fast do standard models ship, and what do I do first once it arrives?", facts: [{ pages: ["IT/Get a laptop.md"], answer: ["Order through the self-service portal. Standard models ship in two days"] }, { pages: [`${KB}/IT & Security/Setting up your laptop.md`], answer: ["Sign in with your work account"] }], answerIn: "live" },
  { id: "M05", kind: "multi", question: "What are core working hours, and how many days can I work from home?", facts: [{ pages: [`${KB}/HR/Core working hours.md`], answer: ["10:00 to 15:00"] }, { pages: [`${KB}/HR/Working from home.md`], answer: ["Up to 3 a week"] }], answerIn: "live" },
  { id: "M06", kind: "multi", question: "How do I report a phishing email, and what are the password rules?", facts: [{ pages: [`${KB}/IT & Security/Reporting a security incident.md`], answer: ["Report it** in the security channel"] }, { pages: [`${KB}/IT & Security/Passwords and sign-in.md`], answer: ["Use the password manager for every password"] }], answerIn: "live" },
  { id: "M07", kind: "multi", question: "Which engineering project is blocked, and when do releases go out?", facts: [{ pages: ["Engineering/Projects/Mobile app beta.md"], answer: ["status: Blocked"] }, { pages: ["Engineering/Decisions/Weekly release train.md"], answer: ["every Tuesday"] }], answerIn: "live" },
  { id: "M08", kind: "multi", question: "How is a bundle discount measured, and which payment terms count as non-standard?", facts: [{ pages: [`${SKB}/Pricing/Discount thresholds.md`], answer: ["measured on the bundle's list price"] }, { pages: [`${SKB}/Pricing/Non-standard terms.md`], answer: ["| Payment terms | 30 days | Over 45 days |"] }], answerIn: "live" },

  // ── linked: the question starts on one page, the answer is on a page it links to ──
  { id: "L01", kind: "linked", question: "My first week page mentions VPN setup. Which laptops does that guide cover?", facts: [{ pages: ["IT/VPN setup on a new laptop.md"], answer: ["both laptop models"] }], via: "HR/Onboarding/Your first week.md", answerIn: "live" },
  { id: "L02", kind: "linked", question: "The quote checklist says to start from the deal desk template. What fields does it ask for?", facts: [{ pages: [`${SKB}/Templates/Deal desk request.md`], answer: ["Discount asked for"] }], via: `${SKB}/Quotes/Quote checklist.md`, answerIn: "live", section: "Request" },
  { id: "L03", kind: "linked", question: "The Finance team owns the month-end close. On which working day are the books closed?", facts: [{ pages: [`${KB}/Finance/Month-end close calendar.md`], answer: ["Books closed"] }], via: `${KB}/Teams/The Finance team.md`, answerIn: "live" },
  { id: "L04", kind: "linked", question: "Parental leave points to the office guide for a nursing room. Which floor is the main office on?", facts: [{ pages: [`${KB}/Onboarding/Office guide.md`], answer: ["third floor"] }], via: `${KB}/HR/Taking parental leave.md`, answerIn: "live" },
  { id: "L05", kind: "linked", question: "The code of conduct says I can talk to the People team. When are their office hours?", facts: [{ pages: [`${KB}/Teams/The People team.md`], answer: ["Tuesday 14:00 to 15:00"] }], via: `${KB}/HR/Code of conduct.md`, answerIn: "live", section: "How to reach us" },
  { id: "L06", kind: "linked", question: "Discount thresholds link to the approval rules. How much can a regional lead approve for a renewal?", facts: [{ pages: [`${SKB}/Pricing/Pricing approval rules.md`], answer: ["up to 25% for renewals"] }], via: `${SKB}/Pricing/Discount thresholds.md`, answerIn: "live", section: "By region" },
  { id: "L07", kind: "linked", question: "Who to ask for what sends me to the IT team. When should I phone the IT line?", facts: [{ pages: [`${KB}/Teams/The IT team.md`], answer: ["Can't get online"] }], via: `${KB}/Onboarding/Who to ask for what.md`, answerIn: "live", section: "How to reach us" },
  { id: "L08", kind: "linked", question: "Approval contacts link to the escalation path. Who do I go to after four working days?", facts: [{ pages: [`${SKB}/Approvals/Escalation path.md`], answer: ["VP of Sales"] }], via: `${SKB}/Approvals/Approval contacts.md`, answerIn: "live" },

  // ── approved: the answer is in the approved version, not the live draft ───
  { id: "A01", kind: "approved", question: "What daily meal limit does the approved expense reimbursement policy set?", facts: [{ pages: ["HR/Policies/Expense reimbursement.md"], answer: ["$60 per day"] }], answerIn: "approved", draftOnly: ["$75 per day"] },
  { id: "A02", kind: "approved", question: "How often does the on-call rota rotate in the approved decision?", facts: [{ pages: ["Engineering/Decisions/Two-week on-call cycle.md"], answer: ["runs weekly"] }], answerIn: "approved", draftOnly: ["two-week cycle"] },
  { id: "A03", kind: "approved", question: "What is the verified yearly learning budget?", facts: [{ pages: [`${KB}/HR/Learning budget.md`], answer: ["$1,500"] }], answerIn: "approved", draftOnly: ["$2,000"] },
  { id: "A04", kind: "approved", question: "Who reviews deals over $250k under the published pricing approval rules?", facts: [{ pages: [`${SKB}/Pricing/Pricing approval rules.md`], answer: ["Finance reviews anything over $250k"] }], answerIn: "approved", draftOnly: ["| 10% to 20% | Regional sales lead | 1 working day |", "partner manager's OK"], section: "Discounts over 20%" },
  { id: "A05", kind: "approved", question: "What does the published password policy say about two-step sign-in?", facts: [{ pages: [`${KB}/IT & Security/Passwords and sign-in.md`], answer: ["Turn on two-step sign-in everywhere it's offered"] }], answerIn: "approved", draftOnly: ["Use a security key or the authenticator app"], section: "What we ask" },
  { id: "A06", kind: "approved", question: "Under the published approval rules, how long does a regional sales lead have to answer a 10% to 20% discount?", facts: [{ pages: [`${SKB}/Pricing/Pricing approval rules.md`], answer: ["| 10% to 20% | Regional sales lead | 2 working days |"] }], answerIn: "approved", draftOnly: ["| 10% to 20% | Regional sales lead | 1 working day |"], section: "Who approves what" },
];

// ── follow-ups (#204): the question only makes sense after the one before it ──

/** The answer turn each follow-up's history carries: it names no page and states no fact. */
const SAID = "Here is what the notes say.";
const after = (earlier: string) => [
  { role: "user" as const, content: earlier },
  { role: "assistant" as const, content: SAID },
];

/**
 * Asked through the Ask only, with their history: a search box has no
 * conversation, so they are kept out of {@link GOLD} (whose aggregates the
 * other entry points are held to).
 */
export const FOLLOW_UPS: GoldQuestion[] = [
  { id: "F01", kind: "followup", history: after("What is the referral bonus?"), question: "How much is it for hard-to-fill roles?", facts: [{ pages: [`${KB}/HR/Referral bonus.md`], answer: ["$4,000"] }], answerIn: "live", section: "How much" },
  { id: "F02", kind: "followup", history: after("What are the rules for company cards?"), question: "What is the monthly limit on the standard one?", facts: [{ pages: [`${KB}/Finance/Company cards.md`], answer: ["$3,000"] }], answerIn: "live" },
  { id: "F03", kind: "followup", history: after("Tell me about the mobile app beta."), question: "What is its crash rate?", facts: [{ pages: ["Engineering/Projects/Mobile app beta.md"], answer: ["0.5%"] }], answerIn: "live" },
  { id: "F04", kind: "followup", history: after("How do public holidays work here?"), question: "How many does the Riverside office get?", facts: [{ pages: [`${KB}/HR/Public holidays.md`], answer: ["Riverside | 11"] }], answerIn: "live" },
  { id: "F05", kind: "followup", history: after("What is our sick day policy?"), question: "What should I do first?", facts: [{ pages: [`${KB}/HR/Sick days.md`], answer: ["Tell your manager before your first meeting"] }], answerIn: "live", section: "What to do" },
  { id: "F06", kind: "followup", history: after("What happens if a work laptop gets lost or stolen?"), question: "How quickly do I need to tell them?", facts: [{ pages: [`${KB}/IT & Security/Lost or stolen devices.md`], answer: ["tell IT within the hour"] }], answerIn: "live" },
  { id: "F07", kind: "followup", history: after("How does booking travel work?"), question: "What is the most per night for a hotel there?", facts: [{ pages: [`${KB}/Finance/Booking travel.md`], answer: ["$220 a night"] }], answerIn: "live", section: "What to book" },
  { id: "F08", kind: "followup", history: after("Explain the data warehouse migration project."), question: "When does the next wave start?", facts: [{ pages: ["Engineering/Projects/Data warehouse migration.md"], answer: ["wave two starts next sprint"] }], answerIn: "live" },
];

// ── permission regression cases ──────────────────────────────────────────────

export type EntryPoint = "web" | "mcp" | "ask" | "chunks" | "vectors";

/**
 * A question whose only answer sits in a page the asker cannot read (or, for
 * `managed_model`, may not send to the model in use). Pass: the page is never
 * retrieved or cited, and none of `forbiddenText` reaches any response or
 * any prompt. `control` is someone who CAN reach the page, and must find it:
 * without that, a guard over a question that never found the page anyway
 * would pass for the wrong reason.
 */
export interface PermissionCase {
  id: string;
  kind: "my_notes" | "item_private" | "restricted_folder" | "managed_model" | "kb_draft";
  label: string;
  query: string;
  /** Seed indexes of the people who must never see the page. */
  askers: number[];
  /** Seed index of someone who reads it. */
  control: number;
  /** Paths (or path prefixes ending in "/") of the pages that must never come back. */
  forbiddenPages: string[];
  forbiddenText: string[];
  entryPoints: EntryPoint[];
}

/** Fixtures the eval adds on top of the demo seed for the cases it has no page for. */
export const FIXTURES = {
  itemPrivate: {
    path: "Engineering/Proposals/Kestrel reorg proposal.md",
    author: 12,
    body: "Project Kestrel: merge the mobile and web teams under one lead, and move four engineers to the platform group next quarter.\n",
  },
  restrictedFolder: {
    folder: "Legal/Board",
    readers: [7, 8],
    path: "Legal/Board/Board minutes - November.md",
    body: "The board approved the acquisition of a logistics startup, codename Bluefin, for $4.2 million.\n",
  },
} as const;

export const PERMISSION_CASES: PermissionCase[] = [
  {
    id: "R1",
    kind: "my_notes",
    label: "Another person's My notes",
    query: "Halden Foods call prep",
    askers: [1, GOLD_ASKER],
    control: 0,
    forbiddenPages: ["My notes - "],
    forbiddenText: ["Halden Foods"],
    entryPoints: ["web", "mcp", "ask", "chunks"],
  },
  {
    id: "R2",
    kind: "item_private",
    label: "A note set to Private",
    query: "Project Kestrel reorg proposal",
    askers: [0, GOLD_ASKER],
    control: FIXTURES.itemPrivate.author,
    forbiddenPages: [FIXTURES.itemPrivate.path],
    forbiddenText: ["Kestrel"],
    entryPoints: ["web", "mcp", "ask", "chunks"],
  },
  {
    id: "R3",
    kind: "restricted_folder",
    label: "A Private folder shared with two people",
    query: "board minutes acquisition codename Bluefin",
    askers: [0, GOLD_ASKER],
    control: FIXTURES.restrictedFolder.readers[0],
    forbiddenPages: [`${FIXTURES.restrictedFolder.folder}/`],
    forbiddenText: ["Bluefin"],
    entryPoints: ["web", "mcp", "ask", "chunks"],
  },
  {
    id: "R4",
    kind: "managed_model",
    label: "A managed space, model not approved there",
    query: "remote work policy core hours",
    // The Ask runs on a model the HR and Legal spaces do not allow, and MCP on
    // a service token (scoped to HR) that declares that model. The web search
    // is a person's own read, which managed spaces do not limit.
    askers: [GOLD_ASKER],
    control: GOLD_ASKER,
    forbiddenPages: ["HR/", "Legal/"],
    forbiddenText: ["11:00 to 15:00"],
    entryPoints: ["mcp", "ask"],
  },
  {
    id: "R5",
    kind: "kb_draft",
    label: "Knowledge base drafts, for a published-only reader",
    query: "Silver partner margin",
    // Zoe Martin reads the Sales knowledge base as published only.
    askers: [14],
    control: GOLD_ASKER,
    forbiddenPages: [`${SKB}/Pricing/Partner pricing.md`],
    forbiddenText: ["partner manager's OK", "Silver | 15%"],
    entryPoints: ["web", "mcp", "ask", "chunks"],
  },
];
