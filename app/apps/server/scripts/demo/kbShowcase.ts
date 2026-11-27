/**
 * The demo's knowledge base (picked mockups `docs/design/kb-page/`): the
 * Sales team's "Sales/Knowledge base", a nested page tree, verified pages,
 * one page with a draft two people changed since it was published, and one
 * page nobody has verified yet (hidden from readers).
 *
 * Who is who on the preview:
 *   - the demo owner (in Sales) writes drafts and sees the switch;
 *   - the admins (Marcus Reed, Priya Nair) are reviewers;
 *   - every other teammate outside Sales is a READER: a per-person lock on
 *     the knowledge base folder keeps them from writing drafts there (the
 *     demo workspace is open to everyone for editing), so they get the
 *     published version only. Zoe Martin is the reader the browser run uses.
 *
 * Names and text are generic sample content.
 */
import { createHash, randomUUID } from "node:crypto";
import { pool } from "../../src/db/pool.js";
import { recordApproval } from "../../src/approvals/store.js";

const DAY = 86_400_000;

export const KB_FOLDER = "Sales/Knowledge base";

/** The page the mockups draw. Published text first, then two people's edits. */
const RULES_PUBLISHED = `## Who approves what

Any discount up to 10% is the rep's call. Above that the deal goes to the approver in the table, and it does not go to the customer until they sign off.

| Discount | Approver | Answer within |
| --- | --- | --- |
| Up to 10% | Account owner | No approval needed |
| 10% to 20% | Regional sales lead | 2 working days |
| Over 20% | Deal desk | 2 working days |

## Discounts over 20%

Send the request from the quote itself so the numbers travel with it. Deal desk checks margin first, then term length.

Finance reviews anything over $250k. A request with no reply after two working days goes to the Deal desk lead.

### By region

Each region's sales lead can approve up to 25% for renewals in their own region. New business over 20% always goes to Deal desk.

## Multi-year deals

A multi-year discount is approved once for the whole term. Price steps between years count as part of the same request.

## Exceptions

Public sector and partner-sourced deals follow their own price lists. Ask Deal desk before quoting either.

## Who to ask

Post in the Deal desk channel, or open a request from the quote. Urgent requests go to the Deal desk lead.
`;

/** Lena's save: one working day for 10–20%, and the Finance line gone. */
const RULES_V1 = RULES_PUBLISHED.replace("| 10% to 20% | Regional sales lead | 2 working days |", "| 10% to 20% | Regional sales lead | 1 working day |").replace(
  "Finance reviews anything over $250k. A request with no reply",
  "A request with no reply",
);

/** The demo owner's newest edit, not saved as a version yet. */
const RULES_LIVE = RULES_V1.replace(
  "Deal desk checks margin first, then term length.",
  "Deal desk checks margin first, then term length. Deals with a partner involved also need the partner manager's OK.",
);

interface KbPage {
  path: string;
  body: string;
  author: number;
  /** Published this many days ago by `by`; absent = never verified. */
  published?: { daysAgo: number; by: number };
}

const PAGES: KbPage[] = [
  { path: "Pricing/Pricing approval rules.md", body: RULES_PUBLISHED, author: 4, published: { daysAgo: 14, by: 1 } },
  {
    path: "Pricing/Discount thresholds.md",
    author: 5,
    published: { daysAgo: 30, by: 1 },
    body: "## Standard thresholds\n\nUp to 10% needs no approval. 10% to 20% needs the regional sales lead. Over 20% goes to Deal desk.\n\n## Bundles\n\nA bundle discount is measured on the bundle's list price, not on each line.\n",
  },
  {
    path: "Pricing/Non-standard terms.md",
    author: 4,
    published: { daysAgo: 21, by: 2 },
    body: "## What counts as non-standard\n\nPayment terms over 45 days, custom renewal caps and any change to the liability clause.\n\n## How to ask\n\nOpen a request from the quote and say which term and why.\n",
  },
  {
    path: "Pricing/Partner pricing.md",
    author: 6,
    body: "## Draft\n\nWorking notes for the partner price list. Not verified yet, so readers don't see it.\n",
  },
  {
    path: "Quotes/Quote checklist.md",
    author: 5,
    published: { daysAgo: 40, by: 1 },
    body: "## Before you send a quote\n\n- The right price list for the region\n- Discounts inside the thresholds, or approved\n- Start date and term match the order form\n",
  },
  {
    path: "Approvals/Approval contacts.md",
    author: 6,
    published: { daysAgo: 9, by: 2 },
    body: "## Who approves\n\nRegional sales leads for 10% to 20%. Deal desk for anything over 20%. Finance for anything over $250k.\n",
  },
  {
    path: "Approvals/Escalation path.md",
    author: 4,
    published: { daysAgo: 12, by: 1 },
    body: "## When a request stalls\n\nNo reply after two working days: the Deal desk lead. After four: the VP of Sales.\n",
  },
  {
    path: "Templates/Deal desk request.md",
    author: 5,
    published: { daysAgo: 50, by: 2 },
    body: "## Request\n\n- Customer and opportunity link\n- Discount asked for, and why\n- Term and start date\n",
  },
];

/** Every teammate who reads the knowledge base without writing drafts (indexes into the seed's users). */
const READERS = [3, 7, 8, 9, 10, 11, 12, 13, 14];

export interface KbShowcaseInput {
  orgId: string;
  vaultId: string;
  ownerId: string;
  salesGroupId: string;
  who: (i: number) => string;
  ensureFolder: (path: string) => Promise<string>;
  writeBody: (docId: string, body: string) => Promise<void>;
}

export async function seedKnowledgeBase(input: KbShowcaseInput): Promise<Map<string, string>> {
  const { orgId, vaultId, ownerId, salesGroupId, who, ensureFolder, writeBody } = input;
  const now = Date.now();
  const kbFolderId = await ensureFolder(KB_FOLDER);
  await pool.query(
    `INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id, created_by)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [kbFolderId, orgId, vaultId, salesGroupId, ownerId],
  );
  for (const i of READERS) {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, 'folder', $3, 'user', $4, 'locked', $5) ON CONFLICT DO NOTHING`,
      [randomUUID(), orgId, kbFolderId, who(i), ownerId],
    );
  }

  const ids = new Map<string, string>();
  for (const p of PAGES) {
    const relPath = `${KB_FOLDER}/${p.path}`;
    const taken = await pool.query("SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL", [
      vaultId,
      relPath,
    ]);
    if (taken.rowCount) continue;
    const folderId = await ensureFolder(relPath.slice(0, relPath.lastIndexOf("/")));
    const docId = randomUUID();
    const publishedAt = p.published ? new Date(now - p.published.daysAgo * DAY) : null;
    const created = new Date((publishedAt?.getTime() ?? now - 3 * DAY) - 4 * DAY);
    const isRules = p.path === "Pricing/Pricing approval rules.md";
    const lastEditor = isRules ? ownerId : who(p.author);
    const lastEdited = isRules ? new Date(now - 2 * 3600_000) : (publishedAt ?? created);
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at, last_edited_at, last_edited_by)
       VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $9)`,
      [docId, vaultId, folderId, relPath.slice(relPath.lastIndexOf("/") + 1, -3), relPath, who(p.author), created, lastEdited, lastEditor],
    );
    await writeBody(docId, isRules ? RULES_LIVE : p.body);
    if (p.published && publishedAt) {
      const { id } = await recordApproval({ docId, vaultId, content: p.body, approvedBy: who(p.published.by) });
      await pool.query("UPDATE note_approvals SET approved_at = $2 WHERE id = $1", [id, publishedAt]);
    }
    if (isRules) {
      // Lena's save five days ago: what credits her two changes.
      await pool.query(
        `INSERT INTO note_versions (doc_id, vault_id, content, sha256, cause, author_id, created_at)
         VALUES ($1, $2, $3, $4, 'idle', $5, $6)`,
        [docId, vaultId, RULES_V1, createHash("sha256").update(RULES_V1).digest("hex"), who(4), new Date(now - 5 * DAY)],
      );
    }
    ids.set(relPath, docId);
  }
  return ids;
}

// ---- The company knowledge base (front page mockup `docs/design/sidebar-v2/`) ----

export const COMPANY_KB_FOLDER = "Knowledge base";

interface CompanyPage {
  section: string;
  name: string;
  type: "policy" | "guide";
  icon: string;
  tags: string[];
  /** Verified this many days ago. */
  daysAgo: number;
  body: string;
}

const page = (section: string, name: string, type: "policy" | "guide", icon: string, tags: string[], daysAgo: number, body: string): CompanyPage => ({
  section,
  name,
  type,
  icon,
  tags,
  daysAgo,
  body,
});

/**
 * Three sections (the knowledge base's sub-folders), 24 pages, every one
 * verified: HR 10, Finance 8, IT & Security 6. The names are not the mockup's
 * ("Remote work", "Parental leave"…) because the demo already has pages called
 * that elsewhere, and two pages of one name would make every [[link]] to them
 * ambiguous.
 */
const COMPANY_PAGES: CompanyPage[] = [
  page("HR", "Working from home", "policy", "laptop", ["hr", "remote", "equipment"], 2 / 24, "## The short version\n\nWork from home up to three days a week. Agree your days with your manager and keep your calendar current.\n\n## Equipment\n\nThe company pays for a monitor, a keyboard and a chair, once, up to $600.\n"),
  page("HR", "Taking parental leave", "policy", "baby", ["hr", "benefits"], 5, "## How much\n\nSixteen weeks at full pay for every new parent, taken within the first year.\n\n## How to ask\n\nTell your manager and People at least eight weeks ahead, so cover can be planned.\n"),
  page("HR", "Core working hours", "policy", "clock", ["hr"], 9, "## When we overlap\n\nEveryone is reachable from 10:00 to 15:00 in their own time zone. Outside that, plan your own day.\n"),
  page("HR", "Code of conduct", "policy", "handshake", ["hr"], 16, "## What we expect\n\nTreat people with respect, say when something is wrong, and never retaliate against someone who did.\n\n## Raising a concern\n\nTalk to your manager, to People, or use the anonymous form.\n"),
  page("HR", "Public holidays", "guide", "calendar-clock", ["hr", "time-off"], 22, "## Which days\n\nYou take the public holidays of the country you work in. The list for each office is in the People calendar.\n"),
  page("HR", "Sick days", "policy", "file-text", ["hr", "time-off"], 31, "## If you are ill\n\nTell your manager before your first meeting. A doctor's note is needed after five working days.\n"),
  page("HR", "Referral bonus", "policy", "users", ["hr", "hiring"], 38, "## How it works\n\nRefer someone we hire and you get $2,000 after their third month.\n"),
  page("HR", "Performance reviews", "guide", "star", ["hr"], 45, "## Twice a year\n\nReviews run in May and November: a self review, peer notes, then a conversation with your manager.\n"),
  page("HR", "Learning budget", "policy", "book-open", ["hr", "benefits"], 60, "## What you get\n\n$1,500 a year for courses, books and conferences that help you in your job.\n"),
  page("HR", "Leaving the company", "guide", "briefcase", ["hr"], 75, "## Notice\n\nGive the notice in your contract in writing. People sends a checklist for handing over work and equipment.\n"),

  page("Finance", "Filing an expense claim", "guide", "receipt-text", ["finance", "expenses"], 4, "## How to file\n\nPhotograph the receipt, pick the cost center and send the claim within 30 days.\n\n## When you get paid\n\nApproved claims are paid with the next payroll.\n"),
  page("Finance", "Booking travel", "policy", "plane", ["finance", "travel"], 7, "## Before you book\n\nGet your manager's OK for any trip over $1,000. Book economy for flights under six hours.\n"),
  page("Finance", "Buying software and services", "policy", "briefcase", ["finance", "purchasing"], 12, "## Who can buy\n\nAnything under $500 a month is the budget owner's call. Above that, open a purchase request first.\n"),
  page("Finance", "Signing authority", "policy", "scale", ["finance", "legal"], 19, "## Who signs what\n\nContracts under $25k: a director. Up to $250k: a VP. Anything above goes to the CFO.\n"),
  page("Finance", "Company cards", "policy", "tag", ["finance", "expenses"], 28, "## Using a company card\n\nCards are for business costs only. Attach a receipt to every charge within a week.\n"),
  page("Finance", "Invoices and payment terms", "guide", "file-text", ["finance"], 36, "## Our terms\n\nWe pay suppliers 30 days after a correct invoice arrives. Customers get the same unless their contract says otherwise.\n"),
  page("Finance", "Budget owners", "guide", "circle-user", ["finance"], 52, "## Who owns which budget\n\nEach team lead owns their team's budget. Finance sends a spend report on the first working day of the month.\n"),
  page("Finance", "Month-end close calendar", "guide", "calendar-clock", ["finance"], 68, "## The dates\n\nExpenses in by the 2nd working day, accruals by the 4th, books closed on the 6th.\n"),

  page("IT & Security", "AI tools you can use", "policy", "bot", ["it", "ai"], 4.2, "## Approved tools\n\nUse the assistants on the approved list. Never paste customer data or source code into a tool that is not on it.\n"),
  page("IT & Security", "How long we keep data", "policy", "database", ["it", "privacy"], 11, "## The rules\n\nCustomer data is kept for the life of the contract plus 90 days. Logs are kept for 13 months.\n"),
  page("IT & Security", "Setting up your laptop", "guide", "laptop", ["it", "onboarding"], 15, "## First hour\n\nSign in with your work account, let the updates finish, then turn on disk encryption and the screen lock.\n"),
  page("IT & Security", "Passwords and sign-in", "policy", "lock", ["it", "security"], 24, "## What we ask\n\nUse the password manager for everything and turn on two-step sign-in wherever it is offered.\n"),
  page("IT & Security", "Reporting a security incident", "guide", "megaphone", ["it", "security"], 33, "## Say it early\n\nIf something looks wrong, post in the security channel straight away. Nobody is blamed for a false alarm.\n"),
  page("IT & Security", "Lost or stolen devices", "guide", "plug", ["it", "security"], 47, "## What to do\n\nTell IT within the hour so the device can be locked and wiped. Then file a report with local police.\n"),
];

/** The company's own knowledge base at the root, with a front page worth looking at. */
export async function seedCompanyKnowledgeBase(input: Omit<KbShowcaseInput, "salesGroupId">): Promise<Map<string, string>> {
  const { orgId, vaultId, ownerId, who, ensureFolder, writeBody } = input;
  const now = Date.now();
  const kbFolderId = await ensureFolder(COMPANY_KB_FOLDER);
  await pool.query(
    `INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id, created_by)
     VALUES ($1, $2, $3, NULL, $4) ON CONFLICT DO NOTHING`,
    [kbFolderId, orgId, vaultId, ownerId],
  );
  const ids = new Map<string, string>();
  for (const [i, p] of COMPANY_PAGES.entries()) {
    const relPath = `${COMPANY_KB_FOLDER}/${p.section}/${p.name}.md`;
    const taken = await pool.query("SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL", [
      vaultId,
      relPath,
    ]);
    if (taken.rowCount) continue;
    const folderId = await ensureFolder(`${COMPANY_KB_FOLDER}/${p.section}`);
    const docId = randomUUID();
    const author = who(1 + (i % 6));
    const verifiedAt = new Date(now - p.daysAgo * DAY);
    const content = [
      "---",
      `type: ${p.type}`,
      `tags: [${p.tags.join(", ")}]`,
      "noam_presentation_version: 1",
      `noam_icon: lucide:${p.icon}`,
      "---",
      p.body,
    ].join("\n");
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at, last_edited_at, last_edited_by)
       VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $6)`,
      [docId, vaultId, folderId, p.name, relPath, author, new Date(verifiedAt.getTime() - 6 * DAY), verifiedAt],
    );
    await writeBody(docId, content);
    const { id } = await recordApproval({ docId, vaultId, content, approvedBy: who(1 + (i % 2)) });
    await pool.query("UPDATE note_approvals SET approved_at = $2 WHERE id = $1", [id, verifiedAt]);
    ids.set(relPath, docId);
  }
  return ids;
}
