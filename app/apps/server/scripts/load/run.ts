// Load harness: drive a running Noam server with a company's worth of people.
//
//   pnpm exec tsx scripts/load/run.ts --server http://127.0.0.1:3010 \
//     --fixture .load/fixture.json --profile company
//
// Black box: everything goes over the server's public HTTP port, exactly as
// the web app and the desktop app talk to it. Seed the fixture with
// scripts/load/seed.ts against the SAME database the server uses.
//
// Each virtual person (VU) does what a real client does:
//   - boots like the web app: get-session, vaults, folders, notes (the tree);
//   - a share of them are desktop clients and also hold the vault replication
//     channel (/vault-sync): hello with an empty manifest (a fresh device, so
//     the server streams the whole readable vault), then a presence heartbeat;
//   - opens a note over /sync (sync-token + Hocuspocus), picked with a Zipf
//     skew so a handful of notes are crowded the way an all-hands doc is;
//   - stays a while, then moves to another note;
//   - editors type small edits into the open note; everyone on that note
//     measures how long each edit took to reach them;
//   - now and then opens a side panel: search, backlinks, recent, tags.
//
// Output: a progress line every 5 s, then a JSON report and a Markdown summary
// in --report-dir, with each threshold marked pass or fail. Exit code 1 when a
// threshold fails (unless --no-fail).
//
// Flags (profile values unless overridden):
//   --profile smoke|company|storm   see PROFILES below [smoke]
//   --users N --ramp S --duration S --editors FRACTION --desktop FRACTION
//   --dwell S        mean seconds on one note before moving on
//   --edit-every S   mean seconds between one editor's edits
//   --panel-every S  mean seconds between one person's side-panel reads
//   --pid PID        sample this process's CPU and memory (the server, when it
//                    runs on the same machine)
//   --database-url   sample Postgres connection counts
//   --report-dir DIR [.load/reports]
//   --shared-ip      send no X-Forwarded-For, as if the server had no proxy in
//                    front (every person then shares one rate-limit bucket)
//   --no-fail        always exit 0
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";

// ---- configuration ---------------------------------------------------------

interface Profile {
  users: number;
  ramp: number;
  duration: number;
  editors: number;
  desktop: number;
  dwell: number;
  editEvery: number;
  panelEvery: number;
}

/**
 * smoke   — a quick check that the harness and server work at all.
 * company — about 700 people over a working session: everyone signs in over
 *           two minutes, 15% are typing at any moment, 10% are desktop
 *           clients holding the replication channel.
 * storm   — the same 700 reconnecting within 15 s, as after a server restart
 *           or a network blip. The hardest minute a deployment will see.
 */
const PROFILES: Record<string, Profile> = {
  smoke: { users: 50, ramp: 10, duration: 45, editors: 0.2, desktop: 0.1, dwell: 20, editEvery: 4, panelEvery: 15 },
  company: { users: 700, ramp: 120, duration: 600, editors: 0.15, desktop: 0.1, dwell: 60, editEvery: 5, panelEvery: 30 },
  storm: { users: 700, ramp: 15, duration: 120, editors: 0.15, desktop: 0.1, dwell: 60, editEvery: 5, panelEvery: 30 },
};

/** A threshold is a ceiling on a measured value. */
const THRESHOLDS = [
  { metric: "http.p95", label: "HTTP reads, p95", max: 500, unit: "ms" },
  { metric: "boot.p95", label: "Web boot (session + tree), p95", max: 2000, unit: "ms" },
  { metric: "open.p95", label: "Open a note (token + sync), p95", max: 1500, unit: "ms" },
  { metric: "edit.p95", label: "Edit reaches other viewers, p95", max: 500, unit: "ms" },
  { metric: "edit.p99", label: "Edit reaches other viewers, p99", max: 1500, unit: "ms" },
  { metric: "desktopReady.p95", label: "Desktop vault channel ready, p95", max: 30000, unit: "ms" },
  { metric: "editLoss", label: "Edits not delivered within 10 s", max: 0.001, unit: "ratio" },
  { metric: "errorRate", label: "Failed operations", max: 0.01, unit: "ratio" },
] as const;

const { values } = parseArgs({
  options: {
    server: { type: "string", default: "http://127.0.0.1:3010" },
    fixture: { type: "string", default: ".load/fixture.json" },
    profile: { type: "string", default: "smoke" },
    users: { type: "string" },
    ramp: { type: "string" },
    duration: { type: "string" },
    editors: { type: "string" },
    desktop: { type: "string" },
    dwell: { type: "string" },
    "edit-every": { type: "string" },
    "panel-every": { type: "string" },
    pid: { type: "string" },
    "database-url": { type: "string" },
    "report-dir": { type: "string", default: ".load/reports" },
    "no-fail": { type: "boolean", default: false },
    "shared-ip": { type: "boolean", default: false },
  },
});

const base = PROFILES[values.profile!];
if (!base) throw new Error(`unknown profile ${values.profile}; one of ${Object.keys(PROFILES).join(", ")}`);
const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v));
const P: Profile = {
  users: num(values.users, base.users),
  ramp: num(values.ramp, base.ramp),
  duration: num(values.duration, base.duration),
  editors: num(values.editors, base.editors),
  desktop: num(values.desktop, base.desktop),
  dwell: num(values.dwell, base.dwell),
  editEvery: num(values["edit-every"], base.editEvery),
  panelEvery: num(values["panel-every"], base.panelEvery),
};
const SERVER = values.server!.replace(/\/$/, "");
const WS_BASE = SERVER.replace(/^http/, "ws");

interface Fixture {
  orgId: string;
  vaultId: string;
  users: Array<{ userId: string; email: string; token: string; name: string }>;
  notes: Array<{ id: string; path: string; title: string }>;
}

// ---- metrics -----------------------------------------------------------------

class Samples {
  private v: number[] = [];
  add(x: number) {
    this.v.push(x);
  }
  get count() {
    return this.v.length;
  }
  pct(p: number): number | null {
    if (this.v.length === 0) return null;
    const s = [...this.v].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  }
  summary() {
    return {
      count: this.v.length,
      p50: round(this.pct(50)),
      p95: round(this.pct(95)),
      p99: round(this.pct(99)),
      max: round(this.pct(100)),
    };
  }
}
const round = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

const m = {
  http: new Samples(),
  byRoute: new Map<string, Samples>(),
  boot: new Samples(),
  open: new Samples(),
  edit: new Samples(),
  desktopReady: new Samples(),
  ops: 0,
  failures: new Map<string, number>(),
  editsSent: 0,
  /** One per (edit, other person synced on that note when it was typed). */
  editsExpected: 0,
  editsLost: 0,
  backfillFrames: 0,
  backfillBytes: 0,
  disconnects: 0,
  rateLimited: 0,
};

function fail(kind: string) {
  m.failures.set(kind, (m.failures.get(kind) ?? 0) + 1);
}
const failureCount = () => [...m.failures.values()].reduce((a, b) => a + b, 0);

// ---- helpers -------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Exponential with the given mean, clamped so one VU never stalls forever. */
const expo = (meanS: number) => Math.min(meanS * 4, -Math.log(1 - Math.random()) * meanS) * 1000;

/** Zipf(s) sampler over n ranks, precomputed CDF. */
function zipf(n: number, s = 1.1): () => number {
  const w = Array.from({ length: n }, (_, i) => 1 / Math.pow(i + 1, s));
  const total = w.reduce((a, b) => a + b, 0);
  let acc = 0;
  const cdf = w.map((x) => (acc += x / total));
  return () => {
    const r = Math.random();
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
}

let stopping = false;

/**
 * Each person gets their own client address in X-Forwarded-For, the way a TLS
 * proxy in front of the server (the Compose bundle's Caddy, a load balancer)
 * reports them. Without it every simulated person shares one rate-limit
 * bucket, which no real deployment behind a proxy does. --shared-ip turns it
 * off to reproduce a server exposed with no proxy at all.
 */
const ipFor = new Map<string, string>();
function forwarded(token: string): Record<string, string> {
  if (values["shared-ip"]) return {};
  let ip = ipFor.get(token);
  if (!ip) {
    const n = ipFor.size + 1;
    ip = `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    ipFor.set(token, ip);
  }
  return { "x-forwarded-for": ip };
}

async function http(route: string, token: string, path: string, init: RequestInit = {}): Promise<Response | null> {
  const t0 = performance.now();
  m.ops++;
  try {
    const res = await fetch(SERVER + path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        origin: SERVER,
        ...forwarded(token),
        ...(init.headers ?? {}),
      },
    });
    await res.arrayBuffer();
    const ms = performance.now() - t0;
    if (res.status === 429) m.rateLimited++;
    if (!res.ok) {
      fail(`${route} ${res.status}`);
      return null;
    }
    m.http.add(ms);
    let s = m.byRoute.get(route);
    if (!s) m.byRoute.set(route, (s = new Samples()));
    s.add(ms);
    return res;
  } catch (err) {
    if (!stopping) fail(`${route} ${(err as Error).name}`);
    return null;
  }
}

async function json<T>(route: string, token: string, path: string, init?: RequestInit): Promise<T | null> {
  const t0 = performance.now();
  m.ops++;
  try {
    const res = await fetch(SERVER + path, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin: SERVER, ...forwarded(token) },
    });
    const body = await res.text();
    const ms = performance.now() - t0;
    if (res.status === 429) m.rateLimited++;
    if (!res.ok) {
      fail(`${route} ${res.status}`);
      return null;
    }
    m.http.add(ms);
    let s = m.byRoute.get(route);
    if (!s) m.byRoute.set(route, (s = new Samples()));
    s.add(ms);
    return JSON.parse(body) as T;
  } catch (err) {
    if (!stopping) fail(`${route} ${(err as Error).name}`);
    return null;
  }
}

// ---- edit propagation ----------------------------------------------------------
//
// Every edit carries a marker ⟦<seq>⟧. The load generator is one process, so
// the send time is on the same clock as every receipt; no clock sync needed.

let editSeq = 0;
const MARK = /⟦(\d+)⟧/g;
/** An edit counts as lost if a viewer still on the note has not seen it after this. */
const LOSS_MS = 10_000;

/** Who is synced on each note right now. */
const viewers = new Map<string, Set<object>>();
/** Edits still owed to someone: send time and who has not seen them yet. */
const pending = new Map<number, { at: number; waiting: Set<object> }>();

/**
 * Count marker arrivals on this doc once `armed()` is true. The initial sync
 * of a note replays every marker ever typed into it; those are history, not
 * propagation, so nothing is counted until the provider has synced. Each
 * (edit, viewer) pair counts once.
 */
function observe(doc: Y.Doc, who: object, armed: () => boolean) {
  const text = doc.getText("content");
  text.observe((ev) => {
    if (ev.transaction.local || !armed()) return;
    const now = performance.now();
    for (const op of ev.delta) {
      if (typeof op.insert !== "string") continue;
      for (const hit of op.insert.matchAll(MARK)) {
        const p = pending.get(Number(hit[1]));
        if (p?.waiting.delete(who)) m.edit.add(now - p.at);
      }
    }
  });
}

/**
 * Settle owed edits. A viewer that has had an edit for longer than LOSS_MS
 * without seeing it is a loss. With `leaving`, that viewer is closing the note:
 * edits younger than LOSS_MS are no longer owed to them (not lost, just left).
 * With `final`, the run is over and the same rule applies to everyone.
 */
function settle(opts: { leaving?: object; final?: boolean } = {}) {
  const now = performance.now();
  for (const [seq, p] of pending) {
    for (const who of p.waiting) {
      const old = now - p.at > LOSS_MS;
      if (old) {
        m.editsLost++;
        p.waiting.delete(who);
      } else if (opts.final || who === opts.leaving) {
        m.editsExpected--;
        p.waiting.delete(who);
      }
    }
    if (p.waiting.size === 0) pending.delete(seq);
  }
}

// ---- one virtual person ----------------------------------------------------------

const live = { vus: 0, notesOpen: 0, desktops: 0 };

class VU {
  private provider: HocuspocusProvider | null = null;
  private doc: Y.Doc | null = null;
  private docId: string | null = null;
  private vaultWs: WebSocket | null = null;
  private finished = false;

  constructor(
    private readonly user: Fixture["users"][number],
    private readonly fx: Fixture,
    private readonly editor: boolean,
    private readonly desktop: boolean,
    private readonly pickNote: () => number,
    private readonly until: number,
  ) {}

  async run() {
    live.vus++;
    try {
      // A failed load is retried the way a person reloads the page: up to
      // three more times, a few seconds apart. Each failure still counts.
      let booted = await this.boot();
      for (let a = 1; !booted && a <= 3 && !stopping; a++) {
        await sleep(2000 * a + Math.random() * 1000);
        booted = await this.boot();
      }
      if (!booted) {
        fail("boot gave up");
        return;
      }
      if (this.desktop) this.openVaultChannel();
      let nextPanel = Date.now() + expo(P.panelEvery);
      while (!stopping && Date.now() < this.until) {
        const note = this.fx.notes[this.pickNote()];
        await this.openNote(note.id);
        const leaveAt = Math.min(this.until, Date.now() + expo(P.dwell));
        let nextEdit = Date.now() + expo(P.editEvery);
        while (!stopping && Date.now() < leaveAt) {
          const now = Date.now();
          if (this.editor && now >= nextEdit) {
            this.edit();
            nextEdit = now + expo(P.editEvery);
          }
          if (now >= nextPanel) {
            await this.panel();
            nextPanel = Date.now() + expo(P.panelEvery);
          }
          await sleep(250);
        }
        this.closeNote();
      }
    } finally {
      this.closeNote();
      this.finished = true;
      if (this.vaultWs) {
        (this.vaultWs as WebSocket & { ownClose?: boolean }).ownClose = true;
        this.vaultWs.close();
      }
      live.vus--;
    }
  }

  /** What the web app does on load: session, vault list, then the tree. */
  private async boot(): Promise<boolean> {
    const t0 = performance.now();
    const tok = this.user.token;
    const v = this.fx.vaultId;
    const session = await json("get-session", tok, "/api/auth/get-session");
    if (!session) return false;
    const [vaults, folders, notes] = await Promise.all([
      json("vaults", tok, "/api/vaults"),
      json("folders", tok, `/api/folders?vaultId=${v}`),
      json("notes", tok, `/api/notes?vaultId=${v}`),
    ]);
    if (!vaults || !folders || !notes) return false;
    m.boot.add(performance.now() - t0);
    return true;
  }

  private async openNote(docId: string) {
    const t0 = performance.now();
    const mint = async () => {
      const r = await json<{ token: string }>("sync-token", this.user.token, "/api/sync-token", {
        method: "POST",
        body: JSON.stringify({ docId }),
      });
      if (!r) throw new Error("sync-token failed");
      return r.token;
    };
    let first: string;
    try {
      first = await mint();
    } catch {
      return;
    }
    const doc = new Y.Doc();
    let synced = false;
    observe(doc, this, () => synced);
    let used = false;
    const provider = new HocuspocusProvider({
      url: `${WS_BASE}/sync`,
      name: `vault:${this.fx.vaultId}/note:${docId}`,
      document: doc,
      // The first token is already minted; reconnects mint a fresh one, as the
      // real clients do.
      token: async () => {
        if (!used) {
          used = true;
          return first;
        }
        return mint();
      },
    });
    provider.on("disconnect", () => {
      if (!stopping && this.provider === provider) m.disconnects++;
    });
    this.provider = provider;
    this.doc = doc;
    this.docId = docId;
    live.notesOpen++;
    m.ops++;
    const ok = await new Promise<boolean>((res) => {
      const t = setTimeout(() => res(false), 15_000);
      provider.on("synced", () => {
        if (!synced && this.docId === docId) {
          let set = viewers.get(docId);
          if (!set) viewers.set(docId, (set = new Set()));
          set.add(this);
        }
        synced = true;
        clearTimeout(t);
        res(true);
      });
      provider.on("authenticationFailed", () => {
        clearTimeout(t);
        res(false);
      });
    });
    if (ok) m.open.add(performance.now() - t0);
    else if (!stopping) fail("open-note timeout/auth");
  }

  private closeNote() {
    if (!this.provider) return;
    const provider = this.provider;
    // Clear first, so the disconnect our own destroy() fires is not counted.
    this.provider = null;
    if (this.docId) viewers.get(this.docId)?.delete(this);
    settle({ leaving: this });
    provider.destroy();
    this.doc?.destroy();
    this.doc = null;
    this.docId = null;
    live.notesOpen--;
  }

  private edit() {
    if (!this.doc || !this.provider?.isSynced) return;
    const seq = ++editSeq;
    const text = this.doc.getText("content");
    const others = new Set([...(viewers.get(this.docId!) ?? [])].filter((v) => v !== this));
    pending.set(seq, { at: performance.now(), waiting: others });
    m.editsExpected += others.size;
    // Append a short line, the way someone adds a bullet at the bottom.
    text.insert(text.length, `\n- note from ${this.user.name} ⟦${seq}⟧`);
    m.editsSent++;
  }

  /** One side-panel read, chosen at random. */
  private async panel() {
    const v = this.fx.vaultId;
    const tok = this.user.token;
    const r = Math.random();
    if (r < 0.35) {
      const words = ["plan", "review", "onboarding", "budget", "runbook", "launch", "policy", "retrospective"];
      const q = words[Math.floor(Math.random() * words.length)];
      await http("search", tok, `/api/vaults/${v}/search?q=${q}&k=10`);
    } else if (r < 0.6 && this.docId) {
      await http("backlinks", tok, `/api/vaults/${v}/notes/${this.docId}/backlinks`);
    } else if (r < 0.85) {
      await http("recent", tok, `/api/vaults/${v}/recent`);
    } else {
      await http("tags", tok, `/api/vaults/${v}/tags`);
    }
  }

  /** Desktop clients also hold the vault replication channel. */
  private openVaultChannel() {
    const t0 = performance.now();
    void (async () => {
      const r = await json<{ token: string }>("vault-sync-token", this.user.token, "/api/vault-sync-token", {
        method: "POST",
        body: JSON.stringify({ vaultId: this.fx.vaultId }),
      });
      // This person's run may have ended while the token was in flight.
      if (!r || stopping || this.finished) return;
      const ws = new WebSocket(`${WS_BASE}/vault-sync`);
      this.vaultWs = ws;
      (ws as WebSocket & { ownClose?: boolean }).ownClose = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let ready = false;
      m.ops++;
      ws.on("open", () => {
        ws.send(JSON.stringify({ t: "hello", token: r.token, manifest: {}, origin: `load-${this.user.userId}` }));
        live.desktops++;
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          m.backfillFrames++;
          m.backfillBytes += (data as Buffer).length;
          return;
        }
        const f = JSON.parse(String(data)) as { t?: string };
        if (f.t === "ready" && !ready) {
          ready = true;
          m.desktopReady.add(performance.now() - t0);
          heartbeat = setInterval(() => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({ t: "presence", docId: this.docId, name: this.user.name, color: "#5b8def", status: "active" }));
          }, 10_000);
        }
      });
      ws.on("close", () => {
        if (heartbeat) clearInterval(heartbeat);
        live.desktops--;
        // A close the harness made itself (this person's run ended) is not a
        // server failure; only an unexpected close counts.
        if (!stopping && !(ws as WebSocket & { ownClose?: boolean }).ownClose) {
          m.disconnects++;
          if (!ready) fail("vault-sync closed before ready");
        } else if (!ready) {
          // The run ended while this desktop was still in its first sync. That
          // is a failure, and its wait so far goes in as a ready sample (a lower
          // bound), so one quick desktop cannot pass the check for 69 stuck ones.
          m.desktopReady.add(performance.now() - t0);
          fail("desktop not ready when the run ended");
        }
      });
      ws.on("error", () => {});
    })();
  }
}

// ---- resource sampling -------------------------------------------------------------

const resource = { rssMaxMb: 0, cpuSamples: new Samples(), pgConnMax: 0, genCpu: new Samples() };
let lastProc: { t: number; ticks: number } | null = null;
let lastGen = { t: performance.now(), cpu: process.cpuUsage() };

function sampleProc(pid: string) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024;
    resource.rssMaxMb = Math.max(resource.rssMaxMb, rss);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    const ticks = Number(stat[11]) + Number(stat[12]); // utime + stime, from field 14
    const t = performance.now();
    if (lastProc) resource.cpuSamples.add(((ticks - lastProc.ticks) / 100 / ((t - lastProc.t) / 1000)) * 100);
    lastProc = { t, ticks };
  } catch {
    /* process gone or not Linux */
  }
}

function sampleGenerator() {
  const t = performance.now();
  const cpu = process.cpuUsage(lastGen.cpu);
  resource.genCpu.add(((cpu.user + cpu.system) / 1000 / (t - lastGen.t)) * 100);
  lastGen = { t, cpu: process.cpuUsage() };
}

// ---- main --------------------------------------------------------------------------

async function main() {
  const fx = JSON.parse(await readFile(resolve(values.fixture!), "utf8")) as Fixture;
  if (fx.users.length < P.users) {
    throw new Error(`fixture has ${fx.users.length} users; the run needs ${P.users} (seed with --users ${P.users})`);
  }
  const health = await fetch(`${SERVER}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`${SERVER}/health is not answering`);

  const pgPool = values["database-url"] ? new pg.Pool({ connectionString: values["database-url"], max: 1 }) : null;
  const pickNote = zipf(fx.notes.length);
  const started = Date.now();
  const until = started + (P.ramp + P.duration) * 1000;
  console.error(
    `Load run: ${P.users} people over ${P.ramp}s ramp + ${P.duration}s steady; ` +
      `${Math.round(P.editors * 100)}% editing, ${Math.round(P.desktop * 100)}% desktop; ${fx.notes.length} notes`,
  );

  const ticker = setInterval(async () => {
    settle();
    if (values.pid) sampleProc(values.pid);
    sampleGenerator();
    if (pgPool) {
      try {
        const { rows } = await pgPool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()",
        );
        resource.pgConnMax = Math.max(resource.pgConnMax, rows[0].n);
      } catch {
        /* ignore */
      }
    }
    const s = Math.round((Date.now() - started) / 1000);
    console.error(
      `[${String(s).padStart(4)}s] people ${live.vus} · notes open ${live.notesOpen} · desktop ${live.desktops} · ` +
        `edits ${m.editsSent} (lost ${m.editsLost}) · edit p95 ${round(m.edit.pct(95)) ?? "-"} ms · http p95 ${round(m.http.pct(95)) ?? "-"} ms · ` +
        `failures ${failureCount()}` +
        (values.pid ? ` · server rss ${Math.round(resource.rssMaxMb)} MB` : ""),
    );
  }, 5000);

  // Ramp: people arrive evenly over the ramp window. Editors and desktop
  // clients are spread through the arrival order, not bunched at one end.
  const runs: Promise<void>[] = [];
  const nEditors = Math.round(P.users * P.editors);
  const nDesktop = Math.round(P.users * P.desktop);
  for (let i = 0; i < P.users; i++) {
    // Bresenham-style spread: exactly nEditors / nDesktop people, evenly spaced.
    const spread = (n: number, k: number) => Math.floor(((k + 1) * n) / P.users) > Math.floor((k * n) / P.users);
    const editor = spread(nEditors, i);
    const desktop = spread(nDesktop, (i + Math.floor(P.users / 2)) % P.users);
    const vu = new VU(fx.users[i], fx, editor, desktop, pickNote, until);
    runs.push(vu.run().catch(() => fail("vu crashed")));
    await sleep((P.ramp * 1000) / P.users);
  }
  await Promise.all(runs);
  settle({ final: true });
  stopping = true;
  clearInterval(ticker);
  await pgPool?.end();

  // ---- report ----------------------------------------------------------------------
  const errorRate = m.ops === 0 ? 0 : failureCount() / m.ops;
  const values_: Record<string, number | null> = {
    "http.p95": m.http.pct(95),
    "boot.p95": m.boot.pct(95),
    "open.p95": m.open.pct(95),
    "edit.p95": m.edit.pct(95),
    "edit.p99": m.edit.pct(99),
    "desktopReady.p95": m.desktopReady.pct(95),
    editLoss: m.editsExpected === 0 ? null : m.editsLost / m.editsExpected,
    errorRate,
  };
  // A check with no samples fails when the run should have produced some:
  // "no desktop ever got ready" is a failure, not "n/a".
  const expected: Record<string, boolean> = {
    "edit.p95": m.editsExpected > 0,
    "edit.p99": m.editsExpected > 0,
    editLoss: m.editsExpected > 0,
    "desktopReady.p95": nDesktop > 0,
  };
  const checks = THRESHOLDS.map((t) => {
    const v = values_[t.metric];
    const value = v === null ? null : t.unit === "ratio" ? v : round(v);
    const pass = v === null ? ((expected[t.metric] ?? true) ? false : null) : v <= t.max;
    return { ...t, value, pass };
  });
  const report = {
    when: new Date().toISOString(),
    server: SERVER,
    profile: values.profile,
    config: P,
    fixture: { users: fx.users.length, notes: fx.notes.length },
    host: { generatorCpuP95: round(resource.genCpu.pct(95)), serverCpuP95: round(resource.cpuSamples.pct(95)), serverRssMaxMb: Math.round(resource.rssMaxMb) || null, pgConnectionsMax: resource.pgConnMax || null },
    totals: { ops: m.ops, failures: Object.fromEntries(m.failures), editsSent: m.editsSent, editsExpected: m.editsExpected, editReceipts: m.edit.count, editsLost: m.editsLost, disconnects: m.disconnects, rateLimited: m.rateLimited, backfillFrames: m.backfillFrames, backfillMb: Math.round((m.backfillBytes / 1e6) * 10) / 10 },
    latencyMs: {
      http: m.http.summary(),
      boot: m.boot.summary(),
      openNote: m.open.summary(),
      editPropagation: m.edit.summary(),
      desktopReady: m.desktopReady.summary(),
      byRoute: Object.fromEntries([...m.byRoute].map(([k, s]) => [k, s.summary()])),
    },
    checks,
  };

  const dir = resolve(values["report-dir"]!);
  await mkdir(dir, { recursive: true });
  const stamp = report.when.replace(/[:.]/g, "-");
  const jsonPath = join(dir, `load-${values.profile}-${stamp}.json`);
  const mdPath = join(dir, `load-${values.profile}-${stamp}.md`);
  await writeFile(jsonPath, JSON.stringify(report, null, 2));
  await writeFile(mdPath, markdown(report));
  console.log(markdown(report));
  console.error(`Report: ${mdPath}`);

  const failed = checks.some((c) => c.pass === false);
  if (failed && !values["no-fail"]) process.exitCode = 1;
  // Providers keep timers; exit explicitly once the report is written.
  setTimeout(() => process.exit(), 100);
}

function markdown(r: any): string {
  const ms = (x: number | null) => (x === null ? "–" : `${x}`);
  const lines = [
    `# Noam load run: ${r.profile}`,
    "",
    `${r.when} against ${r.server}. ${r.config.users} people (ramp ${r.config.ramp}s, steady ${r.config.duration}s), ` +
      `${Math.round(r.config.editors * 100)}% editing, ${Math.round(r.config.desktop * 100)}% desktop clients, ` +
      `${r.fixture.notes} notes.`,
    "",
    "| Check | Limit | Measured | Result |",
    "|---|---|---|---|",
    ...r.checks.map((c: any) => `| ${c.label} | ${c.unit === "ratio" ? `${c.max * 100}%` : `${c.max} ms`} | ${c.value === null ? "no samples" : c.unit === "ratio" ? `${(c.value * 100).toFixed(2)}%` : `${c.value} ms`} | ${c.pass === null ? "n/a" : c.pass ? "pass" : "FAIL"} |`),
    "",
    "| Latency (ms) | count | p50 | p95 | p99 | max |",
    "|---|---|---|---|---|---|",
    ...[
      ["HTTP reads (all)", r.latencyMs.http],
      ["Web boot", r.latencyMs.boot],
      ["Open note", r.latencyMs.openNote],
      ["Edit propagation", r.latencyMs.editPropagation],
      ["Desktop channel ready", r.latencyMs.desktopReady],
      ...Object.entries(r.latencyMs.byRoute).map(([k, v]) => [`  ${k}`, v]),
    ].map(([k, s]: any) => `| ${k} | ${s.count} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.p99)} | ${ms(s.max)} |`),
    "",
    `Operations ${r.totals.ops}, edits sent ${r.totals.editsSent} (owed to other viewers ${r.totals.editsExpected} times, received ${r.totals.editReceipts}, lost ${r.totals.editsLost}), ` +
      `disconnects ${r.totals.disconnects}, HTTP 429s ${r.totals.rateLimited}, desktop backfill ${r.totals.backfillFrames} frames / ${r.totals.backfillMb} MB.`,
    `Failures: ${Object.keys(r.totals.failures).length === 0 ? "none" : Object.entries(r.totals.failures).map(([k, v]) => `${k} ×${v}`).join(", ")}.`,
    "",
    `Server CPU p95 ${r.host.serverCpuP95 ?? "–"}% · server RSS max ${r.host.serverRssMaxMb ?? "–"} MB · Postgres connections max ${r.host.pgConnectionsMax ?? "–"} · load generator CPU p95 ${r.host.generatorCpuP95}%.`,
    r.host.generatorCpuP95 > 80
      ? "\n> The load generator itself was above 80% CPU, so latencies include its own queueing. Run it on a separate machine for numbers you can quote."
      : "",
  ];
  return lines.join("\n") + "\n";
}

if (!existsSync(resolve(values.fixture!))) {
  console.error(`No fixture at ${values.fixture}. Seed one with scripts/load/seed.ts first.`);
  process.exit(2);
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
