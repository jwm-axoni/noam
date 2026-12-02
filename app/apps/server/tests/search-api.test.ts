import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { buildSnippet, encodeSearchCursor, highlightTerms, queryFingerprint, rankHashOf } from "../src/http/routes/search.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedItemPrivate, seedMember, seedNote, seedOrg, seedShare, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The web client's search and personal-space lookup
 * (`src/http/routes/search.ts`, `GET /vaults/:id/personal-space` in
 * `src/http/routes/features.ts`): every hit, snippet and count over the
 * caller's readable set only.
 */

const app = createApp(testAppDeps());

async function req(user: TestUser | null, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(new Request(`http://local/api${path}`, { method, headers }));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const get = (user: TestUser | null, path: string) => req(user, "GET", path);
const search = (user: TestUser | null, vault: string, query: string) =>
  get(user, `/vaults/${vault}/search?${query}`);

/** Store a note body as CRDT state and index it. */
async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

const SPEC_BODY = "---\ntype: spec\ncodename: zebrafm\n---\n# Spec\nThe **quarterly** roadmap covers the <b>launch</b> plan.";

let n = 0;
async function fixture() {
  const org = await seedOrg("Example Team", `search-${++n}-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@search.test`);
  const alice = await signUp(`alice-${randomUUID()}@search.test`);
  const bob = await signUp(`bob-${randomUUID()}@search.test`);
  const outsider = await signUp(`out-${randomUUID()}@search.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedMember(org, bob.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const eng = await seedFolder(vault, null, "Eng", "Eng");

  const spec = await seedNote(vault, eng, "Eng/spec.md", alice.userId);
  await body(spec, SPEC_BODY);
  const deal = await seedNote(vault, null, "deal.md", bob.userId);
  await body(deal, "A roadmap for the deal.");
  // Item-Private, shared with bob by name.
  const secret = await seedNote(vault, eng, "Eng/secret.md", bob.userId);
  await body(secret, "Secret roadmap: confidential pinecone.");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, bob.userId, "view");
  // Hidden kinds and a deleted note.
  const companion = await seedNote(vault, eng, "Eng/Eng.md", alice.userId);
  await body(companion, "---\nnoam_kind: folder-presentation\n---\nroadmap companion");
  const indexPage = await seedNote(vault, eng, "Eng/_Index.md", alice.userId);
  await body(indexPage, "---\nnoam_kind: index\n---\nroadmap index");
  const gone = await seedNote(vault, eng, "Eng/gone.md", alice.userId);
  await body(gone, "A deleted roadmap.");
  await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
  // Bob's personal space.
  const ps = await req(bob, "POST", `/vaults/${vault}/personal-space`);
  expect(ps.status).toBe(201);
  const personal = await seedNote(vault, ps.body.folderId, `${ps.body.path}/mine.md`, bob.userId);
  await body(personal, "My private roadmap about pinecone.");

  return {
    org, vault, owner, alice, bob, outsider,
    personalSpace: { folderId: ps.body.folderId as string, path: ps.body.path as string },
    notes: { spec, deal, secret, companion, indexPage, gone, personal },
  };
}
type Fx = Awaited<ReturnType<typeof fixture>>;

describe("search API", () => {
  let f: Fx;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await resetDb();
  });

  describe("GET /vaults/:vaultId/search", () => {
    it("returns only readable, live, non-hidden notes", async () => {
      const res = await search(f.alice, f.vault, "q=roadmap");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.items.map((i: any) => i.docId).sort()).toEqual([f.notes.spec, f.notes.deal].sort());
      expect(res.body.total).toBe(2);
      expect(res.body.nextCursor).toBeNull();
      const text = JSON.stringify(res.body);
      for (const id of [f.notes.secret, f.notes.personal, f.notes.companion, f.notes.indexPage, f.notes.gone]) {
        expect(text).not.toContain(id);
      }
      expect(text).not.toContain("pinecone");
      expect(text).not.toContain("confidential");

      // Nothing at all for a word only unreadable notes hold: no row, no count.
      const leak = await search(f.alice, f.vault, "q=pinecone");
      expect(leak.body).toEqual({ items: [], nextCursor: null, total: 0 });
      // Not even for the owner: a personal space and an item set to Private stay closed.
      const asOwner = await search(f.owner, f.vault, "q=pinecone");
      expect(asOwner.body.total).toBe(0);

      // Bob reads both.
      const asBob = await search(f.bob, f.vault, "q=pinecone");
      expect(asBob.body.items.map((i: any) => i.docId).sort()).toEqual([f.notes.secret, f.notes.personal].sort());
    });

    it("cuts a plain-text snippet with correct match offsets, never frontmatter", async () => {
      const res = await search(f.alice, f.vault, "q=ROADMAP%20launch");
      const spec = res.body.items.find((i: any) => i.docId === f.notes.spec);
      expect(spec).toMatchObject({ relPath: "Eng/spec.md", approval: "none", freshness: null });
      const { text, matches } = spec.snippet;
      expect(text).toBe("Spec The quarterly roadmap covers the launch plan.");
      expect(matches.map(([s, e]: [number, number]) => text.slice(s, e))).toEqual(["roadmap", "launch"]);
      for (const bad of ["---", "type:", "zebrafm", "**", "<b>", "#"]) expect(text).not.toContain(bad);

      // A frontmatter-only hit finds the note but never shows the frontmatter.
      const fm = await search(f.alice, f.vault, "q=zebrafm");
      expect(fm.body.items.map((i: any) => i.docId)).toEqual([f.notes.spec]);
      expect(fm.body.items[0].snippet.text).not.toContain("zebrafm");
      expect(fm.body.items[0].snippet.matches).toEqual([]);
    });

    it("windows a long body around the first match", async () => {
      const filler = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
      const id = await seedNote(f.vault, null, "long.md", f.alice.userId);
      await body(id, `${filler} needle ${filler} needle end`);
      const res = await search(f.alice, f.vault, "q=needle");
      const { text, matches } = res.body.items[0].snippet;
      expect(text.startsWith("…")).toBe(true);
      expect(text.endsWith("…")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(182);
      expect(matches.length).toBe(1);
      expect(text.slice(matches[0][0], matches[0][1])).toBe("needle");
    });

    it("matches a title/path substring and punctuation-only queries", async () => {
      const byPath = await search(f.alice, f.vault, "q=spe");
      expect(byPath.body.items.map((i: any) => i.docId)).toEqual([f.notes.spec]);

      const id = await seedNote(f.vault, null, "lang.md", f.alice.userId);
      await body(id, "We write C++ daily.");
      const punct = await search(f.alice, f.vault, `q=${encodeURIComponent("++")}`);
      expect(punct.body.items.map((i: any) => i.docId)).toEqual([id]);
      const { text, matches } = punct.body.items[0].snippet;
      expect(text.slice(matches[0][0], matches[0][1])).toBe("++");
    });

    it("treats LIKE wildcards in q as literal characters", async () => {
      const pct = await seedNote(f.vault, null, "pct.md", f.alice.userId);
      await body(pct, "Growth was 50% this year.");
      const und = await seedNote(f.vault, null, "und.md", f.alice.userId);
      await body(und, "Call snake_case helpers.");
      const bs = await seedNote(f.vault, null, "bs.md", f.alice.userId);
      await body(bs, "Path C:\\temp here.");
      const ids = async (q: string) =>
        (await search(f.alice, f.vault, `q=${encodeURIComponent(q)}`)).body.items.map((i: any) => i.docId);
      expect(await ids("%")).toEqual([pct]);
      expect(await ids("_")).toEqual([und]);
      expect(await ids("\\")).toEqual([bs]);
      const inj = await search(f.alice, f.vault, `q=${encodeURIComponent("x' OR '1'='1")}`);
      expect(inj.status).toBe(200);
      expect(inj.body.total).toBe(0);
    });

    it("indexes and finds a note with an over-long title", async () => {
      const id = await seedNote(f.vault, null, "long.md", f.alice.userId);
      const title = Array.from({ length: 200000 }, (_, i) => `w${i}`).join(" ");
      await pool.query("UPDATE notes SET title = $2 WHERE id = $1", [id, title]);
      await body(id, "A body about a narwhal.");
      const rows = await pool.query("SELECT 1 FROM note_index WHERE doc_id = $1", [id]);
      expect(rows.rowCount).toBe(1);
      expect((await search(f.alice, f.vault, "q=narwhal")).body.items.map((i: any) => i.docId)).toEqual([id]);
    });

    it("ranks a title hit first and reports approval and freshness like notes-list", async () => {
      const titled = await seedNote(f.vault, null, "Roadmap.md", f.alice.userId);
      await body(titled, "Plans.");
      await pool.query("INSERT INTO note_approvals (doc_id, vault_id, revision, content) VALUES ($1, $2, $3, $4)", [
        f.notes.spec,
        f.vault,
        revisionOf(SPEC_BODY),
        "approved",
      ]);
      await pool.query("INSERT INTO note_approvals (doc_id, vault_id, revision, content) VALUES ($1, $2, 'old', 'old')", [
        f.notes.deal,
        f.vault,
      ]);
      await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
      await pool.query("INSERT INTO note_freshness (doc_id, org_id, vault_id, state) VALUES ($1, $2, $3, 'due')", [
        f.notes.spec,
        f.org,
        f.vault,
      ]);
      const res = await search(f.alice, f.vault, "q=roadmap");
      expect(res.body.items[0].docId).toBe(titled);
      const byId = new Map(res.body.items.map((i: any) => [i.docId, i]));
      expect(byId.get(f.notes.spec)).toMatchObject({ approval: "approved", freshness: "due" });
      expect(byId.get(f.notes.deal)).toMatchObject({ approval: "draft", freshness: null });
      expect(byId.get(titled)).toMatchObject({ approval: "none" });
    });

    it("pages with a keyset cursor: no duplicates, no skips, stable total", async () => {
      const want: string[] = [];
      for (let i = 0; i < 7; i++) {
        const id = await seedNote(f.vault, null, `p${i}.md`, f.alice.userId);
        await body(id, `pagination item ${i}`);
        want.push(id);
      }
      // Identical rank and time for all but one: the id breaks the tie.
      await pool.query("UPDATE notes SET last_edited_at = '2026-01-01T00:00:00Z' WHERE id = ANY($1::text[])", [
        want.slice(1),
      ]);
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await search(
          f.alice,
          f.vault,
          `q=pagination&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.total).toBe(7);
        expect(res.body.items.length).toBeLessThanOrEqual(3);
        seen.push(...res.body.items.map((i: any) => i.docId));
        cursor = res.body.nextCursor;
        if (++pages > 10) throw new Error("paging did not end");
      } while (cursor);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(seen.length);
      expect([...seen].sort()).toEqual([...want].sort());

      // A cursor past the end (of this same ranking) still reports the total.
      const first = await search(f.alice, f.vault, `q=pagination&limit=3`);
      const held = JSON.parse(Buffer.from(String(first.body.nextCursor).split(".")[0]!, "base64url").toString("utf8"));
      const past = encodeSearchCursor({ ...held, s: "-1", t: "0", d: "0" }, f.alice.userId, f.vault);
      const end = await search(f.alice, f.vault, `q=pagination&cursor=${past}`);
      expect(end.body).toEqual({ items: [], nextCursor: null, total: 7 });
    });

    it("refuses bad input with 400s", async () => {
      // A cursor for q=a that is right in every other way (binding, rank hash), so each
      // malformed case below can only be refused by the guard it names.
      const all = await search(f.alice, f.vault, "q=a&limit=50");
      expect(all.body.total).toBeLessThanOrEqual(50);
      const ids: string[] = all.body.items.map((i: any) => i.docId);
      expect(ids.length).toBeGreaterThan(0);
      const r = rankHashOf(ids.map((d) => ({ d })));
      const good = encodeSearchCursor({ h: queryFingerprint("a"), s: "1", t: "1", d: ids[0]!, r }, f.alice.userId, f.vault);
      expect((await search(f.alice, f.vault, `q=a&cursor=${good}`)).status).toBe(200);
      const cases: Array<[string, string]> = [
        ["", "query_required"],
        ["q=", "query_required"],
        ["q=%20%20", "query_required"],
        [`q=${"a".repeat(201)}`, "invalid_query"],
        ["q=a%00b", "invalid_query"],
        ["q=a&limit=0", "invalid_limit"],
        ["q=a&limit=51", "invalid_limit"],
        ["q=a&limit=abc", "invalid_limit"],
        ["q=a&cursor=garbage", "invalid_cursor"],
        [`q=a&cursor=${encodeSearchCursor({ h: queryFingerprint("b"), s: "1", t: "1", d: ids[0]!, r }, f.alice.userId, f.vault)}`, "invalid_cursor"],
        [`q=a&cursor=${encodeSearchCursor({ h: queryFingerprint("a"), s: "1", t: "1", d: `${ids[0]}\u0000`, r }, f.alice.userId, f.vault)}`, "invalid_cursor"],
      ];
      for (const [query, code] of cases) {
        const res = await search(f.alice, f.vault, query);
        expect(res.status, query).toBe(400);
        expect(res.body.code, query).toBe(code);
      }
      expect((await search(f.alice, f.vault, `q=${"a".repeat(200)}`)).status).toBe(200);
    });

    it("gates like the sidebar lists", async () => {
      expect((await search(null, f.vault, "q=roadmap")).status).toBe(401);
      expect((await search(f.outsider, f.vault, "q=roadmap")).status).toBe(403);
      expect((await search(f.alice, randomUUID(), "q=roadmap")).status).toBe(404);
    });

    it("keeps the legacy semantic search for ?k= callers", async () => {
      const res = await search(f.alice, f.vault, "q=roadmap&k=5");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.results)).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(f.notes.secret);
      expect((await search(f.outsider, f.vault, "q=roadmap&k=5")).status).toBe(403);
    });
  });

  describe("snippet helpers", () => {
    it("drops negated terms and the or operator", () => {
      expect(highlightTerms('alpha -beta or "gamma delta"')).toEqual({ terms: ["alpha", "gamma", "delta"], whole: true });
      expect(highlightTerms("#")).toEqual({ terms: ["#"], whole: false });
    });
    it("never cuts a surrogate pair at either end", () => {
      const s = buildSnippet("😀".repeat(200) + "、needle、" + "😀".repeat(200), "needle");
      expect(s.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
      expect(s.text.slice(s.matches[0][0], s.matches[0][1])).toBe("needle");
    });
    it("highlights whole words only, case-insensitively", () => {
      const s = buildSnippet("Specs and spec and SPEC.", "spec");
      expect(s.matches.map(([a, b]) => s.text.slice(a, b))).toEqual(["spec", "SPEC"]);
    });
  });

  describe("GET /vaults/:vaultId/personal-space", () => {
    async function counts() {
      const { rows } = await pool.query(
        `SELECT (SELECT count(*) FROM folders)::int AS folders,
                (SELECT count(*) FROM personal_spaces)::int AS spaces,
                (SELECT count(*) FROM shares)::int AS shares`,
      );
      return rows[0];
    }

    it("finds the caller's space without writing anything", async () => {
      const before = await counts();
      const res = await get(f.bob, `/vaults/${f.vault}/personal-space`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(f.personalSpace);
      expect(await counts()).toEqual(before);
    });

    it("is 404 no_personal_space and never creates one", async () => {
      const before = await counts();
      const res = await get(f.alice, `/vaults/${f.vault}/personal-space`);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("no_personal_space");
      expect(await counts()).toEqual(before);
      // Still none on a second look.
      expect((await get(f.alice, `/vaults/${f.vault}/personal-space`)).status).toBe(404);
    });

    it("gates like the POST", async () => {
      expect((await get(null, `/vaults/${f.vault}/personal-space`)).status).toBe(401);
      expect((await get(f.outsider, `/vaults/${f.vault}/personal-space`)).status).toBe(403);
      expect((await get(f.bob, `/vaults/${randomUUID()}/personal-space`)).status).toBe(404);
    });
  });
});
