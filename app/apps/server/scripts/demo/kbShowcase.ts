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
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
    author: 5, published: { daysAgo: 30, by: 1 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:percent\nnoam_icon_color: green\nnoam_cover: \"preset:meadow\"\n---\nEvery discount has an owner. Stay inside your threshold and you can quote straight away; go over it and the deal needs an approval first, see [[Pricing approval rules]].\n\n## Standard thresholds\n\n| Discount off list | Who approves | Notes |\n| --- | --- | --- |\n| Up to 10% | You | Note the reason in the quote |\n| 10% to 20% | Regional sales lead | Approved in the quote tool |\n| Over 20% | Deal desk | Send the request from the quote |\n\n## Bundles\n\nA bundle discount is measured on the bundle's list price, not on each line. A 15% bundle discount is a 15% discount, even if one line inside it is at 40%.\n\n> [!tip] Trade, don't give\n> Ask for something back for every discount: a longer term, a case study, or payment up front.\n\n## Renewals\n\nRenewal discounts use the same thresholds, measured against the customer's current price, not list.\n",
  },
  {
    path: "Pricing/Non-standard terms.md",
    author: 4, published: { daysAgo: 21, by: 2 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:file-pen-line\nnoam_icon_color: amber\nnoam_cover: \"preset:sand\"\n---\nOur standard terms cover almost every deal. When a customer asks for something different, it goes to Deal desk and Legal before you agree to anything.\n\n## What counts as non-standard\n\n| Term | Standard | Needs approval when |\n| --- | --- | --- |\n| Payment terms | 30 days | Over 45 days |\n| Renewal price cap | None | Any cap |\n| Liability | Our standard clause | Any change |\n| Termination | End of term | Early exit rights |\n\n## How to ask\n\n1. Open a request from the quote and say which term and why.\n2. Attach the customer's redline if there is one.\n3. Deal desk replies within two working days, Legal within three.\n\n> [!warning] Don't agree in the room\n> If a customer asks for a change on a call, say you'll come back to them. A \"yes\" said out loud is hard to take back.\n",
  },
  {
    path: "Pricing/Partner pricing.md",
    author: 6,
    body: "## Draft\n\nWorking notes for the partner price list. Not verified yet, so readers don't see it.\n\n| Partner tier | Margin |\n| --- | --- |\n| Registered | 10% |\n| Silver | 15% |\n| Gold | To be agreed |\n",
  },
  {
    path: "Quotes/Quote checklist.md",
    author: 5, published: { daysAgo: 40, by: 1 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:list-checks\nnoam_icon_color: blue\nnoam_cover: \"preset:sky\"\n---\nRun through this list before any quote leaves your hands. It takes two minutes and saves most of the back-and-forth with Deal desk.\n\n## Before you send a quote\n\n- [ ] The right price list for the customer's region\n- [ ] Discounts inside the [[Discount thresholds]], or approved\n- [ ] Start date and term match the order form\n- [ ] Billing contact and address filled in\n- [ ] Any [[Non-standard terms]] approved and attached\n\n## Common mistakes\n\n| Mistake | What happens |\n| --- | --- |\n| Wrong region's price list | The quote is rejected at booking |\n| Term on quote differs from order form | Finance holds the invoice |\n| Missing billing contact | First invoice goes nowhere |\n\n> [!tip] Use the template\n> Start from [[Deal desk request]] when you need an approval, so the numbers travel with the quote.\n",
  },
  {
    path: "Approvals/Approval contacts.md",
    author: 6, published: { daysAgo: 9, by: 2 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:contact\nnoam_icon_color: violet\nnoam_cover: \"preset:lilac\"\n---\nWho approves what, and how fast they answer. If a request has waited longer than the time below, follow the [[Escalation path]].\n\n| Approval | Who | Answer within |\n| --- | --- | --- |\n| 10% to 20% discount | Regional sales lead | 2 working days |\n| Over 20% discount | Deal desk | 2 working days |\n| Deals over $250k | Finance | 3 working days |\n| Non-standard terms | Deal desk and Legal | 3 working days |\n\n## Out of office\n\nEach approver names a backup in their calendar when they're away. Deal desk always has someone covering.\n",
  },
  {
    path: "Approvals/Escalation path.md",
    author: 4, published: { daysAgo: 12, by: 1 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:arrow-up-right\nnoam_icon_color: rose\nnoam_cover: \"preset:blush\"\n---\nA request that stalls costs deals. Here's when and how to escalate, politely.\n\n| Waiting | Escalate to |\n| --- | --- |\n| 2 working days | The Deal desk lead |\n| 4 working days | The VP of Sales |\n| Quarter end, any wait | The Deal desk lead straight away |\n\n## How to escalate\n\nReply on the original request so the history stays in one place, and say what's at stake: the deal size and the date the customer needs an answer.\n\n> [!note] Not a complaint\n> Escalating is normal. It tells Deal desk what to prioritise, it doesn't say anyone did anything wrong.\n",
  },
  {
    path: "Templates/Deal desk request.md",
    author: 5, published: { daysAgo: 50, by: 2 },
    body: "---\nnoam_presentation_version: 1\nnoam_icon: lucide:clipboard-list\nnoam_icon_color: slate\nnoam_cover: \"preset:dots\"\n---\nCopy this into your request so Deal desk has everything at once. Complete requests are answered first.\n\n## Request\n\n- **Customer and opportunity link:**\n- **Discount asked for, and why:**\n- **What we get in return:**\n- **Term and start date:**\n- **Deadline the customer gave:**\n\n## Example\n\n| Field | Example |\n| --- | --- |\n| Discount | 24% on a three-year term |\n| Why | Competing offer, customer shared it |\n| In return | Three-year term, case study |\n| Deadline | End of this month |\n",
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

/**
 * The company wiki's pages live as Markdown files under `kb/company/<Section>/`,
 * so they read and review like the pages they become. Each opens with a small
 * `+++` header the seed turns into real frontmatter:
 *
 *   type, icon, color, tags   → `type`, `tags`, `noam_icon`, `noam_icon_color`
 *   cover, cover_y            → `noam_cover` (`preset:<id>` or `image:<key>`)
 *   state                     → `verified <days>` | `draft <days>` | `overdue <days>` | `unverified`
 *
 * A `draft` page was verified `<days>` ago and someone has changed it since:
 * text between `<!-- draft -->` and `<!-- /draft -->` is in the live page
 * only, text between `<!-- published -->` and `<!-- /published -->` in the
 * verified version only. An `overdue` page was last verified so long ago that
 * its re-check date has passed. An `unverified` page was never published, so
 * readers don't see it.
 *
 * Images are original drawings made by `assets/kb/make_images.py`: diagrams
 * (`/attachments/kb-*.png`, referenced from the page text) and covers
 * (`cover-kb-*.jpg`, stored as `attachments/cover-<hash>.jpg` like a web
 * cover upload). Section order (biggest first): HR 10, Finance 8,
 * Onboarding 7, IT & Security 6, Teams 4.
 */
const KB_SOURCE = new URL("./kb/company/", import.meta.url);
const KB_ASSETS = new URL("./assets/kb/", import.meta.url);

/** Who writes each section's pages (indexes into the seed's users). */
const SECTION_AUTHOR: Record<string, number> = { Onboarding: 2, HR: 1, Finance: 5, "IT & Security": 9, Teams: 3 };

export type CompanyPageState = { kind: "verified" | "draft" | "overdue"; daysAgo: number } | { kind: "unverified" };

export interface CompanyPage {
  section: string;
  name: string;
  head: Record<string, string>;
  state: CompanyPageState;
  /** The live text under the frontmatter. */
  live: string;
  /** The verified text under the frontmatter (same as `live` unless a draft). */
  published: string;
}

const DRAFT_ONLY = /<!-- draft -->([\s\S]*?)<!-- \/draft -->/g;
const PUBLISHED_ONLY = /<!-- published -->([\s\S]*?)<!-- \/published -->/g;

export function parseCompanyPage(section: string, name: string, source: string): CompanyPage {
  const m = /^\+\+\+\n([\s\S]*?)\n\+\+\+\n/.exec(source);
  if (!m) throw new Error(`kb page ${section}/${name}: missing +++ header`);
  const head: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) head[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const [kind, days] = (head.state ?? "verified 30").split(/\s+/);
  let state: CompanyPageState;
  if (kind === "unverified") state = { kind };
  else if (kind === "verified" || kind === "draft" || kind === "overdue") state = { kind, daysAgo: Number(days) };
  else throw new Error(`kb page ${section}/${name}: unknown state ${head.state}`);
  const body = source.slice(m[0].length);
  const live = body.replace(DRAFT_ONLY, "$1").replace(PUBLISHED_ONLY, "");
  const published = body.replace(PUBLISHED_ONLY, "$1").replace(DRAFT_ONLY, "");
  if (state.kind !== "draft" && live !== published) throw new Error(`kb page ${section}/${name}: draft markers on a ${state.kind} page`);
  return { section, name, head, state, live, published };
}

/** Every page file, sections in folder order, pages by name. */
export function readCompanyPages(): CompanyPage[] {
  const root = fileURLToPath(KB_SOURCE);
  const out: CompanyPage[] = [];
  for (const section of readdirSync(root).sort()) {
    for (const file of readdirSync(join(root, section)).filter((f) => f.endsWith(".md")).sort()) {
      out.push(parseCompanyPage(section, file.slice(0, -3), readFileSync(join(root, section, file), "utf8")));
    }
  }
  return out;
}

/** Upload the knowledge base's pictures once per vault; file name → stored `attachments/…` path. */
async function seedKbImages(vaultId: string, orgId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const file of readdirSync(fileURLToPath(KB_ASSETS)).sort()) {
    const png = file.endsWith(".png");
    if (!png && !file.endsWith(".jpg")) continue;
    const data = readFileSync(new URL(file, KB_ASSETS));
    const sha256 = createHash("sha256").update(data).digest("hex");
    const relPath = png ? `attachments/${file}` : `attachments/cover-${sha256.slice(0, 16)}.jpg`;
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ($1, $2, $3, $4, $5, $6, decode($7::text, 'base64'), $8, $9)
       ON CONFLICT (vault_id, sha256) DO NOTHING`,
      [randomUUID(), vaultId, orgId, sha256, data.byteLength, png ? "image/png" : "image/jpeg", data.toString("base64"), relPath, file],
    );
    const row = await pool.query<{ rel_path: string }>("SELECT rel_path FROM blobs WHERE vault_id = $1 AND sha256 = $2", [vaultId, sha256]);
    out.set(file, row.rows[0]?.rel_path ?? relPath);
  }
  return out;
}

function companyFrontmatter(p: CompanyPage, images: ReadonlyMap<string, string>): string {
  const lines = [`type: ${p.head.type ?? "guide"}`];
  if (p.head.tags) lines.push(`tags: [${p.head.tags.split(",").map((t) => t.trim()).join(", ")}]`);
  lines.push("noam_presentation_version: 1");
  if (p.head.icon) lines.push(`noam_icon: lucide:${p.head.icon}`);
  if (p.head.color) lines.push(`noam_icon_color: ${p.head.color}`);
  const cover = p.head.cover;
  if (cover?.startsWith("preset:")) lines.push(`noam_cover: ${JSON.stringify(cover)}`);
  else if (cover?.startsWith("image:")) {
    const path = images.get(`cover-kb-${cover.slice(6)}.jpg`);
    if (!path) throw new Error(`kb page ${p.section}/${p.name}: no cover image ${cover}`);
    lines.push(`noam_cover: ${JSON.stringify(path)}`);
  }
  if (cover && p.head.cover_y) lines.push(`noam_cover_y: ${Number(p.head.cover_y)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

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
  const images = await seedKbImages(vaultId, orgId);
  const ids = new Map<string, string>();
  for (const [i, p] of readCompanyPages().entries()) {
    const relPath = `${COMPANY_KB_FOLDER}/${p.section}/${p.name}.md`;
    const taken = await pool.query("SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL", [
      vaultId,
      relPath,
    ]);
    if (taken.rowCount) continue;
    const folderId = await ensureFolder(`${COMPANY_KB_FOLDER}/${p.section}`);
    const docId = randomUUID();
    const author = who(SECTION_AUTHOR[p.section] ?? 1 + (i % 6));
    const head = companyFrontmatter(p, images);
    const live = head + p.live;
    const verifiedAt = p.state.kind === "unverified" ? null : new Date(now - p.state.daysAgo * DAY);
    const created = new Date((verifiedAt?.getTime() ?? now - 2 * DAY) - 6 * DAY);
    // A draft was changed after it was verified, by a teammate, a day ago.
    const editor = p.state.kind === "draft" ? who(4 + (i % 8)) : author;
    const lastEdited = p.state.kind === "draft" ? new Date(now - DAY) : (verifiedAt ?? new Date(now - 2 * DAY));
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at, last_edited_at, last_edited_by)
       VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $9)`,
      [docId, vaultId, folderId, p.name, relPath, author, created, lastEdited, editor],
    );
    await writeBody(docId, live);
    if (verifiedAt) {
      const { id } = await recordApproval({ docId, vaultId, content: head + p.published, approvedBy: who(1 + (i % 2)) });
      await pool.query("UPDATE note_approvals SET approved_at = $2 WHERE id = $1", [id, verifiedAt]);
    }
    ids.set(relPath, docId);
  }
  return ids;
}
