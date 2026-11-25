// Seed a database for the load harness: one company-sized vault.
//
//   DATABASE_URL=postgres://…/noam_load JWT_SECRET=… \
//     pnpm exec tsx scripts/load/seed.ts --users 700 --out .load/fixture.json
//
// Creates one organization ("Example Co"), one vault shared with the whole
// team (the default posture of a new vault), an owner plus N-1 members with
// real password accounts and live sessions, a folder tree, and notes whose
// content is stored as Yjs updates and indexed for search, backlinks and tags,
// exactly as synced notes are. Generic sample data only.
//
// Safety: it WIPES the database it points at, so it refuses unless the
// database name contains "load" (pass --allow-any-db to override) AND the
// database is empty or --reset is given.
//
// The fixture it writes holds bearer session tokens for every seeded user.
// Treat it as a secret for as long as that database exists.
//
// Flags (defaults in brackets):
//   --users N        people in the org, owner included [700]
//   --folders N      top-level team folders [24]
//   --notes N        notes across those folders [2000]
//   --out PATH       fixture path [.load/fixture.json]
//   --reset          truncate a non-empty database first
//   --allow-any-db   skip the database-name guard
import * as Y from "yjs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pool, closePool } from "../../src/db/pool.js";
import { authPool } from "../../src/auth/auth.js";
import { appendUpdate } from "../../src/yjs/persistence.js";
import { indexDoc } from "../../src/index/indexer.js";
import { resetDb, ensureMigrated } from "../../tests/helpers/db.js";
import { createOrg, signUp } from "../../tests/helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedVault, seedVaultGrant } from "../../tests/helpers/seed.js";
import { noteBody, TEAMS, TOPICS } from "./content.js";

const { values } = parseArgs({
  options: {
    users: { type: "string", default: "700" },
    folders: { type: "string", default: "24" },
    notes: { type: "string", default: "2000" },
    out: { type: "string", default: ".load/fixture.json" },
    reset: { type: "boolean", default: false },
    "allow-any-db": { type: "boolean", default: false },
  },
});

const USERS = Number(values.users);
const FOLDERS = Math.min(Number(values.folders), TEAMS.length);
const NOTES = Number(values.notes);
const PASSWORD = "load-test-password-123";

async function pooled<T>(items: T[], width: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

function progress(label: string, done: number, total: number) {
  if (done === total || done % Math.max(1, Math.floor(total / 10)) === 0) {
    console.error(`  ${label}: ${done}/${total}`);
  }
}

async function guard() {
  const dbName = new URL(process.env.DATABASE_URL ?? "postgres://x/").pathname.slice(1);
  if (!values["allow-any-db"] && !/load/i.test(dbName)) {
    throw new Error(
      `refusing to seed database "${dbName}": its name does not contain "load". ` +
        "This script wipes its target. Use a dedicated database, or pass --allow-any-db.",
    );
  }
  await ensureMigrated();
  const { rows } = await pool.query<{ n: string }>(
    `SELECT ((SELECT count(*) FROM "user") + (SELECT count(*) FROM organization)
           + (SELECT count(*) FROM vaults) + (SELECT count(*) FROM notes))::text AS n`,
  );
  if (rows[0].n !== "0" && !values.reset) {
    throw new Error(`database "${dbName}" already holds data (${rows[0].n} users/orgs/vaults/notes); pass --reset to wipe it`);
  }
}

async function main() {
  if (!Number.isInteger(USERS) || USERS < 2) throw new Error("--users must be at least 2");
  if (!Number.isInteger(NOTES) || NOTES < FOLDERS) throw new Error("--notes must be at least --folders");
  await guard();
  await resetDb();
  const t0 = Date.now();

  console.error(`Seeding ${USERS} users, ${FOLDERS} folders, ${NOTES} notes`);
  const owner = await signUp("owner@example.com", PASSWORD, "Owner Example");
  const org = await createOrg(owner, "Example Co", "example-co");
  const vaultId = await seedVault(org.id, "Example Co");
  await seedVaultGrant(org.id, "edit");

  // Members. Sign-up hashes a password with argon2id, which is the slow part;
  // a modest pool keeps the seed CPU-bound without starving the DB pool.
  const users: Array<{ userId: string; email: string; token: string; name: string }> = [
    { userId: owner.userId, email: owner.email, token: owner.token, name: "Owner Example" },
  ];
  const memberIdx = Array.from({ length: USERS - 1 }, (_, i) => i + 1);
  let doneUsers = 0;
  await pooled(memberIdx, 8, async (i) => {
    const email = `person${String(i).padStart(4, "0")}@example.com`;
    const name = `Person ${i}`;
    const u = await signUp(email, PASSWORD, name);
    await seedMember(org.id, u.userId, i % 50 === 0 ? "admin" : "member");
    users.push({ userId: u.userId, email, token: u.token, name });
    progress("users", ++doneUsers, memberIdx.length);
  });

  // Folders: one per team, plus a nested "Archive" in each.
  const folders: Array<{ id: string; path: string }> = [];
  for (let f = 0; f < FOLDERS; f++) {
    const name = TEAMS[f];
    const id = await seedFolder(vaultId, null, name, name, owner.userId);
    folders.push({ id, path: name });
    const archive = await seedFolder(vaultId, id, "Archive", `${name}/Archive`, owner.userId);
    folders.push({ id: archive, path: `${name}/Archive` });
  }

  // Notes, spread over folders, authored by a rotating set of members. Titles
  // are unique so wikilinks between them resolve.
  const titles = Array.from({ length: NOTES }, (_, i) => `${TOPICS[i % TOPICS.length]} ${Math.floor(i / TOPICS.length) + 1}`);
  const notes: Array<{ id: string; path: string; title: string }> = [];
  let doneNotes = 0;
  await pooled(titles, 8, async (title, i) => {
    const folder = folders[i % folders.length];
    const relPath = `${folder.path}/${title}.md`;
    const author = users[i % users.length];
    const docId = await seedNote(vaultId, folder.id, relPath, author.userId);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, noteBody(i, title, titles));
    await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
    doc.destroy();
    await indexDoc(docId);
    notes.push({ id: docId, path: relPath, title });
    progress("notes", ++doneNotes, titles.length);
  });

  notes.sort((a, b) => a.path.localeCompare(b.path));
  const fixture = {
    createdAt: new Date().toISOString(),
    orgId: org.id,
    vaultId,
    password: PASSWORD,
    users,
    notes,
  };
  const out = resolve(values.out!);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(fixture), { mode: 0o600 });
  console.error(`Wrote ${out} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(JSON.stringify({ orgId: org.id, vaultId, users: users.length, notes: notes.length, fixture: out }));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
    await authPool.end().catch(() => {});
  });
