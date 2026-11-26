import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { pool } from "../../db/pool.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import {
  canReadAttachment,
  canWriteAttachment,
  filterReadableBlobs,
  isEmbeddedInVault,
} from "../../permissions/http-gates.js";
import { relAssetPath } from "../../render/note-html.js";
import { getSession } from "../session.js";
import {
  defaultImageImportDeps,
  fetchRemoteImage,
  ImageImportError,
  type ImageImportDeps,
} from "../../attachments/import-url.js";

/**
 * Attachment blob store (spec 02 §2/§5A). BYTEA storage for the MVP; the
 * `storage_url` column is reserved for an S3/R2 upgrade in production.
 *
 * Authorization mirrors the registry routes: any member of the vault (the
 * note collection's owning organization) is edit-capable for its attachments
 * (owner/admin/member). Downloads require the same membership (view is enough —
 * membership *is* the view grant at the vault level).
 *
 *   POST /api/vaults/:vaultId/blobs   raw binary body → store (dedupe by sha256)
 *   GET  /api/vaults/:vaultId/blobs   list metadata
 *   GET  /api/blobs/:id               download bytes with the stored mime
 */
export const blobRoutes = new Hono();

/**
 * Max attachment upload size, and the admission budget that bounds how many
 * uploads may be in flight at once.
 *
 * Sizing rationale (this process runs with V8 capped at 512 MB inside a 1 GiB
 * container, see Dockerfile / railway.json): storing an N-byte blob costs
 * several multiples of N on the heap at peak, because node-postgres has no
 * binary parameter protocol — the bytes must be rendered into a text-encodable
 * form and then serialized into the outgoing wire buffer. With the base64
 * encoding used below that is roughly N (body) + 1.33N (base64) + 1.33N (pg's
 * write buffer) ≈ 3.7N. A 100 MB cap therefore put a SINGLE legal upload at
 * ~370 MB of a 512 MB heap, and two concurrent ones over the container.
 *
 * So: a cap that is generous for real attachments (images, PDFs, short clips)
 * but survivable at ~3.7x, plus a global byte budget so concurrency cannot
 * stack peaks. Both are env-overridable for operators who have sized their
 * container differently. Deliberately local to this file rather than added to
 * config.ts.
 */
const MAX_BLOB_BYTES = positiveEnvInt("MAX_BLOB_BYTES", 25 * 1024 * 1024); // 25 MB

/**
 * Total upload-body bytes admitted concurrently. Must be >= MAX_BLOB_BYTES or a
 * single max-size upload could never be admitted; the budget is what stops N
 * simultaneous uploads from summing past the heap. At the default 50 MB the
 * worst case is ~185 MB of peak heap for uploads.
 */
const MAX_INFLIGHT_UPLOAD_BYTES = Math.max(
  MAX_BLOB_BYTES,
  positiveEnvInt("MAX_INFLIGHT_UPLOAD_BYTES", 2 * MAX_BLOB_BYTES),
);

/** Requests allowed to WAIT for budget before we start shedding with 503. */
const MAX_UPLOAD_QUEUE = 16;

/** How long a queued upload waits for budget before giving up with 503. */
const UPLOAD_WAIT_MS = 30_000;

function positiveEnvInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : fallback;
}

/**
 * FIFO admission control over a byte budget.
 *
 * Peak memory on the upload path is proportional to the size of the bodies
 * being handled, and nothing else bounded it: the size cap limited one request
 * while any number of compliant requests could run at once. Callers reserve
 * their (declared, clamped) body size before touching the body and release it
 * when done.
 *
 * Exported so it can be unit-tested without a database or an HTTP server.
 */
export class ByteBudget {
  private inflight = 0;
  private readonly waiters: Array<{
    bytes: number;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly budget: number,
    private readonly maxQueue: number = MAX_UPLOAD_QUEUE,
    private readonly waitMs: number = UPLOAD_WAIT_MS,
  ) {}

  /** Bytes currently reserved. Test/observability helper. */
  get reserved(): number {
    return this.inflight;
  }

  /** Requests currently waiting for budget. Test/observability helper. */
  get waiting(): number {
    return this.waiters.length;
  }

  /**
   * Reserve `bytes`. Resolves true once admitted, false if the queue is
   * saturated or the wait timed out (caller should shed the request).
   *
   * `inflight === 0` always admits, so a request larger than the whole budget
   * still makes progress instead of deadlocking. Admission is strictly FIFO —
   * a newcomer never jumps a queue — so a large upload can't be starved by a
   * stream of small ones.
   */
  acquire(bytes: number): Promise<boolean> {
    if (this.waiters.length === 0 && this.fits(bytes)) {
      this.inflight += bytes;
      return Promise.resolve(true);
    }
    if (this.waiters.length >= this.maxQueue) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiter = {
        bytes,
        resolve,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(false);
        }, this.waitMs),
      };
      // Never hold the process open just for a queued upload.
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  /** Give back a previous successful reservation. Always call from a `finally`. */
  release(bytes: number): void {
    this.inflight -= bytes;
    if (this.inflight < 0) this.inflight = 0;
    while (this.waiters.length > 0 && this.fits(this.waiters[0].bytes)) {
      const waiter = this.waiters.shift() as (typeof this.waiters)[number];
      clearTimeout(waiter.timer);
      this.inflight += waiter.bytes;
      waiter.resolve(true);
    }
  }

  private fits(bytes: number): boolean {
    return this.inflight === 0 || this.inflight + bytes <= this.budget;
  }
}

const uploadBudget = new ByteBudget(MAX_INFLIGHT_UPLOAD_BYTES);

interface BlobRow {
  id: string;
  sha256: string;
  size: string | number;
  mime: string | null;
  rel_path: string | null;
  filename: string | null;
}

function toMeta(row: BlobRow) {
  return {
    id: row.id,
    sha256: row.sha256,
    size: Number(row.size),
    mime: row.mime,
    relPath: row.rel_path,
    filename: row.filename,
  };
}

// ── upload ────────────────────────────────────────────────────────────────
blobRoutes.post(
  "/vaults/:vaultId/blobs",
  // The size cap has to be enforced BEFORE the body is buffered, otherwise it
  // protects nothing: `arrayBuffer()` on a 10 GB request kills the process long
  // before any post-read check could run. Hono's bodyLimit answers 413 straight
  // from the Content-Length when there is one (no body read at all), and for a
  // chunked/length-less request it reads incrementally and aborts the moment the
  // running total passes maxSize — so the limit is not spoofable by omitting or
  // lying about Content-Length.
  bodyLimit({
    maxSize: MAX_BLOB_BYTES,
    onError: (c) => c.json({ error: "Attachment too large" }, 413),
  }),
  async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }
    // Uploading is a write. A Read-only vault has to refuse it too, or
    // "read-only" would let anyone keep adding bytes to the vault's blob store.
    if (!(await canWriteAttachment(session.userId, vaultId))) {
      return c.json({ error: "This workspace is read-only for you" }, 403);
    }

    // Admission control, after auth (so anonymous callers can never occupy the
    // budget) and before the body is materialized. Reserve the declared size,
    // clamped to the hard cap; an absent/garbage Content-Length reserves the
    // whole cap, which is the honest worst case for a body we can't size yet.
    const declared = Number(c.req.header("content-length"));
    const reserve =
      Number.isFinite(declared) && declared > 0
        ? Math.min(Math.trunc(declared), MAX_BLOB_BYTES)
        : MAX_BLOB_BYTES;
    if (!(await uploadBudget.acquire(reserve))) {
      return c.json({ error: "Too many uploads in flight — retry shortly" }, 503, {
        "Retry-After": "5",
      });
    }
    try {
      // `Buffer.from(ArrayBuffer)` is a VIEW over the already-allocated body, not
      // a copy — the previous `Buffer.from(new Uint8Array(ab))` duplicated the
      // whole payload (Hono also caches the parsed body, so both copies stayed
      // live for the rest of the request).
      const ab = await c.req.arrayBuffer();
      if (ab.byteLength === 0) {
        return c.json({ error: "empty body" }, 400);
      }
      // Belt-and-braces: bodyLimit already enforced this above.
      if (ab.byteLength > MAX_BLOB_BYTES) {
        return c.json({ error: "Attachment too large" }, 413);
      }
      const buf = Buffer.from(ab);

      const mime = c.req.header("content-type") || "application/octet-stream";
      const filename = c.req.header("x-file-name") ?? c.req.query("filename") ?? null;
      const relPath = c.req.header("x-rel-path") ?? c.req.query("relPath") ?? filename;
      const stored = await storeBlob(vaultId, org, buf, mime, relPath, filename);
      return c.json({ ...toMeta(stored.row), deduped: stored.deduped }, stored.deduped ? 200 : 201);
    } finally {
      uploadBudget.release(reserve);
    }
  },
);

// ── import a web image ─────────────────────────────────────────────────────
/**
 * Fetching is overridable so tests can point it at a fake server; production
 * always uses the pinned, private-address-refusing client.
 */
let imageImportDeps: ImageImportDeps = defaultImageImportDeps;

/** At most this many imports fetch at once per process (a counting budget:
 *  one unit per import, a short queue, then 503). */
const IMAGE_IMPORT_CONCURRENCY = positiveEnvInt("IMAGE_IMPORT_CONCURRENCY", 4);
const importSlots = new ByteBudget(IMAGE_IMPORT_CONCURRENCY, 8, 15_000);
export function setImageImportDepsForTests(deps: ImageImportDeps | null): void {
  imageImportDeps = deps ?? defaultImageImportDeps;
}

/**
 * POST /api/vaults/:vaultId/blobs/import-url { url } — fetch one web image (a
 * pasted `![](https://…)`) and store it like an upload, so the note embeds a
 * vault attachment instead of hotlinking a page that may move or vanish. The
 * same gates as an upload (session, member, `canWriteAttachment`) run BEFORE
 * anything is fetched, so nobody who could not upload can make the server
 * reach out. Every network rule lives in `attachments/import-url.ts`. The
 * stored path is the desktop's content-hash name (`attachments/<sha256[0:16]>.<ext>`),
 * and reading it back follows the ordinary attachment gate.
 */
blobRoutes.post("/vaults/:vaultId/blobs/import-url", bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown workspace" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this workspace" }, 403);
  }
  if (!(await canWriteAttachment(session.userId, vaultId))) {
    return c.json({ error: "This workspace is read-only for you", code: "no_write_access" }, 403);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Body must be JSON { url }", code: "invalid_url" }, 400);
  }
  const rawUrl = (body as { url?: unknown } | null)?.url;

  // Imports wait on someone else's server, so they get their own small slot
  // pool and never hold the shared upload budget during the network wait
  // (five hung imports would otherwise starve every attachment upload). The
  // fetched bytes and their base64 copy then take the upload budget like an
  // upload of the same size.
  if (!(await importSlots.acquire(1))) {
    return c.json({ error: "Too many image imports in flight — retry shortly", code: "busy" }, 503, {
      "Retry-After": "5",
    });
  }
  let image;
  try {
    image = await fetchRemoteImage(rawUrl, imageImportDeps);
  } catch (err) {
    if (err instanceof ImageImportError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400);
    }
    throw err;
  } finally {
    importSlots.release(1);
  }
  const reserve = image.bytes.byteLength;
  if (!(await uploadBudget.acquire(reserve))) {
    return c.json({ error: "Too many uploads in flight — retry shortly" }, 503, { "Retry-After": "5" });
  }
  try {
    const sha256 = createHash("sha256").update(image.bytes).digest("hex");
    const name = `${sha256.slice(0, 16)}.${image.ext}`;
    const stored = await storeBlob(vaultId, org, image.bytes, image.mime, `attachments/${name}`, name);
    return c.json({ ...toMeta(stored.row), deduped: stored.deduped }, stored.deduped ? 200 : 201);
  } finally {
    uploadBudget.release(reserve);
  }
});

/**
 * Store `buf` in the vault's blob store, deduped per vault by sha256: a known
 * content hash returns its existing row (adopting `relPath` when safe), so a
 * re-upload never pays the encode/serialize cost at all. Shared by the upload
 * and the image-import routes.
 */
async function storeBlob(
  vaultId: string,
  org: string,
  buf: Buffer,
  mime: string,
  relPath: string | null,
  filename: string | null,
): Promise<{ row: BlobRow; deduped: boolean }> {
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const existing = await pool.query<BlobRow>(
    `SELECT id, sha256, size, mime, rel_path, filename
       FROM blobs WHERE vault_id = $1 AND sha256 = $2`,
    [vaultId, sha256],
  );
  if (existing.rows[0]) {
    return { row: await adoptAttachmentPath(vaultId, existing.rows[0], relPath, filename), deduped: true };
  }

  const id = randomUUID();
  // base64 + server-side `decode`, not a raw Buffer parameter. node-postgres
  // has no binary parameter protocol: handed a Buffer it renders it as a
  // `\x…` HEX string, i.e. 2 bytes of JS string per payload byte, and then
  // serializes that into the outgoing buffer — ~4N on top of the body.
  // base64 is 1.33 bytes per payload byte, so this cuts the dominant
  // allocation on the upload path by a third. Bytes stored are identical.
  const { rows } = await pool.query<BlobRow>(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
     VALUES ($1, $2, $3, $4, $5, $6, decode($7::text, 'base64'), $8, $9)
     RETURNING id, sha256, size, mime, rel_path, filename`,
    [id, vaultId, org, sha256, buf.byteLength, mime, buf.toString("base64"), relPath, filename],
  );
  return { row: rows[0], deduped: false };
}

/** A vault-relative `attachments/…` path an embed can name (no traversal). */
function isAttachmentPath(p: string | null | undefined): p is string {
  return !!p && p.startsWith("attachments/") && relAssetPath(p) === p;
}

/**
 * A dedupe hit hands back the stored row, and the uploader embeds its path. A
 * row with no path, or one outside `attachments/` (a legacy upload), would
 * leave the embed naming a path the server does not have, so the row takes the
 * uploaded `attachments/…` path instead — the sha256 index allows one row per
 * content, so there is no second row to add. Only when that is safe: the old
 * path is embedded by no note (moving it would break theirs), and no other blob
 * of the vault already holds the new path (paths stay unique). Otherwise the
 * row is returned as it is.
 */
async function adoptAttachmentPath(
  vaultId: string,
  row: BlobRow,
  relPath: string | null,
  filename: string | null,
): Promise<BlobRow> {
  if (isAttachmentPath(row.rel_path) || !isAttachmentPath(relPath)) return row;
  if (row.rel_path && (await isEmbeddedInVault(vaultId, row.rel_path))) return row;
  const { rows } = await pool.query<BlobRow>(
    `UPDATE blobs SET rel_path = $3, filename = COALESCE($4, filename)
      WHERE id = $1 AND vault_id = $2
        AND rel_path IS NOT DISTINCT FROM $5
        AND NOT EXISTS (
          SELECT 1 FROM blobs o
           WHERE o.vault_id = $2 AND o.id <> $1 AND lower(o.rel_path) = lower($3)
        )
      RETURNING id, sha256, size, mime, rel_path, filename`,
    [row.id, vaultId, relPath, filename, row.rel_path],
  );
  return rows[0] ?? row;
}

// ── list ──────────────────────────────────────────────────────────────────
blobRoutes.get("/vaults/:vaultId/blobs", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown workspace" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this workspace" }, 403);
  }

  const { rows } = await pool.query<BlobRow>(
    `SELECT id, sha256, size, mime, rel_path, filename
       FROM blobs WHERE vault_id = $1 ORDER BY rel_path`,
    [vaultId],
  );
  // Private-by-default: a scoped member only sees blobs referenced by notes
  // they can read (owner/admin + Open vaults see all). Mirrors the download gate.
  const visible = await filterReadableBlobs(session.userId, vaultId, rows);
  return c.json({ blobs: visible.map(toMeta) });
});

// ── download ────────────────────────────────────────────────────────────────
blobRoutes.get("/blobs/:id", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const id = c.req.param("id");
  // Metadata FIRST, deliberately without `data`. Selecting the bytes up front
  // meant every request — including the ones about to be rejected with 403 —
  // materialized the whole blob several times over (pg renders BYTEA as a hex
  // string twice the blob's size before decoding it to a Buffer). Now only a
  // caller who passes both gates can make the process allocate anything large.
  const { rows } = await pool.query<{
    vault_id: string | null;
    org_id: string | null;
    mime: string | null;
    rel_path: string | null;
  }>("SELECT vault_id, org_id, mime, rel_path FROM blobs WHERE id = $1", [id]);
  const blob = rows[0];
  if (!blob) return c.json({ error: "Blob not found" }, 404);

  // Membership is necessary but not sufficient (via the blob's note collection,
  // or its org_id fallback for legacy rows without vault_id).
  const org = blob.vault_id ? await vaultOrg(blob.vault_id) : blob.org_id;
  if (!org || !(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this workspace" }, 403);
  }
  // Per-attachment ACL: a scoped member may only download a blob referenced by
  // a note they can read (owner/admin + Open vaults are allowed everything).
  // Legacy rows without a vault_id keep membership-only access (no note to gate on).
  if (blob.vault_id && !(await canReadAttachment(session.userId, blob.vault_id, blob.rel_path))) {
    return c.json({ error: "You do not have access to this attachment" }, 403);
  }

  // Authorized: now fetch the bytes.
  //
  // KNOWN LIMITATION (not fixed here, on purpose): this is still a single
  // whole-blob read, so peak heap is a few multiples of the blob size and there
  // is no streaming. node-postgres cannot stream a BYTEA column, so fixing it
  // properly means either large-object support or chunked reads
  // (`substring(data from $2 for $3)`), and the chunked route only performs if
  // the column is also switched to uncompressed storage (`ALTER TABLE blobs
  // ALTER COLUMN data SET STORAGE EXTERNAL`) — otherwise every chunk detoasts
  // the entire value. That is a restructuring of the pg access path with its own
  // correctness surface, so it is written up as a recommendation rather than
  // attempted. The lowered MAX_BLOB_BYTES bounds the damage meanwhile.
  const { rows: dataRows } = await pool.query<{ data: Buffer | null }>(
    "SELECT data FROM blobs WHERE id = $1",
    [id],
  );
  const data = dataRows[0]?.data;
  if (!data) return c.json({ error: "Blob not found" }, 404);

  // The stored MIME is attacker-controlled (taken verbatim from the uploader's
  // content-type). Serve every blob as a non-rendering download: `nosniff`
  // stops the browser MIME-sniffing it into an active document, and
  // `Content-Disposition: attachment` forces a download rather than inline
  // rendering — so a stored text/html blob can't execute as script in the API
  // origin. The desktop reads the raw bytes regardless of these headers.
  return c.body(data, 200, {
    "Content-Type": blob.mime || "application/octet-stream",
    "Content-Length": String(data.byteLength),
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "attachment",
  });
});
