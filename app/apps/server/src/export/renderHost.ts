import { Worker } from "node:worker_threads";
import type { Block } from "./model.js";
import type { RenderReply, RenderRequest } from "./render-worker.js";

/** Wall-clock budget for all the rendering one export may do (`EXPORT_RENDER_TIMEOUT_MS`, default 60 s). */
export function renderTimeoutMs(): number {
  const v = Number(process.env.EXPORT_RENDER_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 60_000;
}
/** Render workers one process runs at once; further exports wait their turn. */
export const EXPORT_MAX_CONCURRENT = 2;
let running = 0;
const waiting: (() => void)[] = [];

/**
 * Run `job` with one of the process's render slots. Exports beyond
 * `EXPORT_MAX_CONCURRENT` queue instead of each starting a worker, so a burst
 * of hostile exports holds two cores, not all of them.
 */
export async function withRenderSlot<T>(job: () => Promise<T>): Promise<T> {
  if (running >= EXPORT_MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
  else running++;
  try {
    return await job();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Heap the render worker may grow to before V8 stops it. */
const WORKER_HEAP_MB = 768;

/** The export could not be built: too slow, too big, or the input broke a renderer. */
export class ExportRenderError extends Error {
  constructor(
    readonly code: "export_too_complex" | "export_failed",
    message: string,
  ) {
    super(message);
  }
}

type Pending = { resolve: (r: RenderReply) => void; reject: (e: Error) => void };

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

type RenderArgs = Omit<Extract<RenderRequest, { op: "render" }>, "id" | "op">;

/**
 * One worker thread per export, shared by every page in it, with ONE deadline
 * for the whole job. Past it, or if the worker dies (out of memory, a stack
 * overflow it could not catch), the worker is terminated and the export fails
 * with a code the route turns into a 422 — the main thread never waits on it
 * past the deadline.
 */
export class RenderHost {
  private worker: Worker;
  private next = 1;
  private pending = new Map<number, Pending>();
  private dead: ExportRenderError | null = null;
  private timer: NodeJS.Timeout;

  constructor(timeoutMs = renderTimeoutMs()) {
    // Under tsx/vitest this module is the .ts source; in production it is dist/*.js.
    const ts = import.meta.url.endsWith(".ts");
    this.worker = new Worker(new URL(ts ? "./render-worker.ts" : "./render-worker.js", import.meta.url), {
      execArgv: ts ? ["--import", "tsx"] : [],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    this.worker.unref();
    this.worker.on("message", (r: RenderReply) => {
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id);
      p.resolve(r);
    });
    this.worker.on("error", (err) => this.fail(new ExportRenderError("export_failed", `Export renderer failed: ${err.message}`)));
    this.worker.on("exit", () => this.fail(new ExportRenderError("export_failed", "Export renderer stopped")));
    this.timer = setTimeout(
      () => this.fail(new ExportRenderError("export_too_complex", "This export took too long to build")),
      timeoutMs,
    );
    this.timer.unref();
  }

  private fail(err: ExportRenderError): void {
    if (this.dead) return;
    this.dead = err;
    clearTimeout(this.timer);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    void this.worker.terminate();
  }

  private call(msg: WithoutId<RenderRequest>, transfer: ArrayBuffer[] = []): Promise<RenderReply> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.next++;
    return new Promise<RenderReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id }, transfer);
    }).then((r) => {
      if (!r.ok) throw new ExportRenderError("export_failed", r.error);
      return r;
    });
  }

  async parse(text: string, relPath: string): Promise<{ blocks: Block[]; images: string[] }> {
    const r = await this.call({ op: "parse", text, relPath });
    if (!("blocks" in r)) throw new ExportRenderError("export_failed", "Unexpected renderer reply");
    return { blocks: r.blocks, images: r.images };
  }

  async render(args: RenderArgs): Promise<Buffer> {
    const r = await this.call({ op: "render", ...args });
    if (!("data" in r)) throw new ExportRenderError("export_failed", "Unexpected renderer reply");
    return Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  /** Build the .zip in the worker (the bytes are copied over, never transferred). */
  async zip(files: { name: string; data: Buffer }[], at: Date): Promise<Buffer> {
    const r = await this.call({
      op: "zip",
      files: files.map((f) => [f.name, new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength)]),
      at: at.getTime(),
    });
    if (!("data" in r)) throw new ExportRenderError("export_failed", "Unexpected renderer reply");
    return Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  close(): void {
    clearTimeout(this.timer);
    this.dead ??= new ExportRenderError("export_failed", "Export renderer closed");
    void this.worker.terminate();
  }
}
