import { Hono, type Context } from "hono";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import type { AskProvider } from "../../ask/provider.js";
import {
  AskError,
  defaultAskLimits,
  orgAllowsModel,
  parseAskInput,
  runAsk,
  type AskInput,
  type AskLimits,
} from "../../ask/service.js";
import { getSession } from "../session.js";

/**
 * The web Ask (src/ask/). Session auth, members only.
 *
 *   GET  /api/orgs/:orgId/ask/status   { configured, model, allowed }
 *   POST /api/orgs/:orgId/ask          { question, vaultId, docId?, selection?, history?, since? }
 *        → { answer, model, citations: [{ docId, title, relPath, revision, approved, headingPath, blockId, passages }],
 *            suggestions?, changes? }
 *
 * `since: "last_read"` (with `docId`) adds what changed in the open note since
 * the caller last read it (`src/reads/`), measured inside the same gates.
 *
 * Refusals: 401 (no session), 403 `not_a_member`, 503 `ask_not_configured`
 * (no `ASK_ANTHROPIC_API_KEY`), 400 (input), 429 `rate_limited`, 403
 * `egress_blocked` + `reason`, `no_access`, `stale_hidden`, 404, 502
 * `ask_provider_error` / `ask_refused`. No route returns the provider key or
 * anything the provider said about a failure.
 *
 * Streamed: the same POST with `Accept: text/event-stream`. Everything up to
 * the model call runs as above, and a refusal there is the same status + JSON.
 * Once the model is called the answer is Server-Sent Events, in this order:
 *   event: sources  { citations }   every source the answer may cite (citation shape)
 *   event: delta    { text }        the answer's text as it is written, 0..n times
 *   event: done     <the JSON body above, exactly>   the source of truth
 * or, instead of `done`, `event: error { error, ...extra }` with the JSON
 * route's code (`ask_provider_error`, `ask_refused`, `internal_error`), after
 * which the deltas are void. Then the stream closes. A client that goes away
 * aborts the model call. Callers that do not ask for the stream get the JSON
 * body, unchanged.
 */

export interface AskRouteDeps {
  docWriter: DocWriter;
  /**
   * null = Ask is off on this server. A function picks the provider per
   * workspace (the server's key, else the workspace's stored one,
   * `connections/ai-settings.ts askProviderForOrg`).
   */
  provider: AskProvider | null | ((orgId: string) => Promise<AskProvider | null>);
  limits?: Partial<AskLimits>;
}

export function createAskRoutes(deps: AskRouteDeps): Hono {
  const routes = new Hono();
  const providerFor = async (orgId: string): Promise<AskProvider | null> =>
    typeof deps.provider === "function" ? deps.provider(orgId) : deps.provider;

  async function memberGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/ask/status", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;
    const provider = await providerFor(gate.orgId);
    if (!provider) return c.json({ configured: false, model: null, allowed: false });
    return c.json({
      configured: true,
      model: provider.model,
      // False when this org's egress allowlist names models but not this one.
      allowed: await orgAllowsModel(gate.orgId, provider.model),
    });
  });

  routes.post("/orgs/:orgId/ask", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;
    const provider = await providerFor(gate.orgId);
    if (!provider) return c.json({ error: "ask_not_configured" }, 503);
    const limits = { ...defaultAskLimits(), ...deps.limits };
    const refusal = (err: AskError) =>
      c.json({ error: err.code, ...err.extra }, err.status as 400 | 403 | 404 | 429 | 502);
    try {
      const input = parseAskInput(await c.req.json().catch(() => undefined), limits);
      const askDeps = { provider, docWriter: deps.docWriter, limits };
      const caller = { userId: gate.userId, orgId: gate.orgId };
      if (wantsStream(c.req.header("accept"))) return await streamAsk(askDeps, caller, input, c.req.raw.signal, refusal);
      const result = await runAsk(askDeps, caller, input);
      return c.json(result);
    } catch (err) {
      if (err instanceof AskError) return refusal(err);
      throw err;
    }
  });

  return routes;
}

/**
 * Only an explicit `text/event-stream` with q > 0: fetch's default `Accept: *\/*`
 * stays JSON, and so does `text/event-stream;q=0` (the caller refused it).
 * Parsed as RFC 9110 writes it: commas and semicolons inside a quoted string
 * never split, and a range with a malformed parameter or q (`q=0x1`, `q=1.5`,
 * a second `q`) does not count.
 */
function wantsStream(accept: string | undefined): boolean {
  if (!accept) return false;
  const ranges = splitUnquoted(accept, ",");
  if (!ranges) return false;
  return ranges.some((range) => {
    const [type, ...params] = splitUnquoted(range, ";")!.map((part) => part.replace(OWS, ""));
    if (type.toLowerCase() !== "text/event-stream") return false;
    let q: string | undefined;
    for (const param of params) {
      if (param === "") continue;
      const m = MEDIA_PARAM.exec(param);
      if (!m) return false;
      if (m[1].toLowerCase() !== "q") continue;
      // One weight, and a valid one: a second `q` is as malformed as a bad first.
      if (q !== undefined || !QVALUE.test(m[2])) return false;
      q = m[2];
    }
    return q === undefined || Number(q) > 0;
  });
}

/** HTTP's optional whitespace is space and tab only (`trim()` would also eat a no-break space). */
const OWS = /^[ \t]+|[ \t]+$/g;

const MEDIA_PARAM = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)=([!#$%&'*+.^_`|~0-9A-Za-z-]+|"(?:[^"\\]|\\.)*")$/;
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** `s` split on `sep` outside quoted strings; null when a quote is left open. */
function splitUnquoted(s: string, sep: string): string[] | null {
  const parts: string[] = [];
  let part = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted && ch === "\\") {
      part += ch + (s[++i] ?? "");
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === sep) {
      parts.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  if (quoted) return null;
  parts.push(part);
  return parts;
}

/**
 * A streamed ask. Waits for `runAsk` to reach the model (`onSources`) or to
 * settle first: settling first means a refusal before the model, answered
 * exactly as the JSON route answers it (the caller's `refusal`). From
 * `onSources` on, the answer is an SSE body that always ends in one `done`
 * or one `error` event and then closes, never half-open. The response is
 * written as it is produced: `text/event-stream` is outside Hono's compress
 * filter, `no-transform` keeps proxies from re-encoding it and
 * `X-Accel-Buffering: no` asks nginx-style proxies not to buffer it.
 */
async function streamAsk(
  askDeps: Parameters<typeof runAsk>[0],
  caller: Parameters<typeof runAsk>[1],
  input: AskInput,
  requestSignal: AbortSignal | undefined,
  refusal: (err: AskError) => Response,
): Promise<Response> {
  const abort = new AbortController();
  requestSignal?.addEventListener("abort", () => abort.abort(), { once: true });
  // A client gone before this point fires no abort event: catch it here.
  if (requestSignal?.aborted) abort.abort();

  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const queued: string[] = [];
  const send = (event: string, data: unknown) => {
    if (closed) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (!controller) {
      queued.push(frame);
      return;
    }
    try {
      controller.enqueue(encoder.encode(frame));
    } catch {
      closed = true;
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      controller?.close();
    } catch {
      /* already closed by the reader */
    }
  };

  let started!: () => void;
  const sourcesReady = new Promise<void>((resolve) => (started = resolve));
  const run = runAsk(askDeps, caller, input, {
    signal: abort.signal,
    onSources: (citations) => {
      send("sources", { citations });
      started();
    },
    onAnswerDelta: (text) => send("delta", { text }),
  });
  const first = await Promise.race([
    sourcesReady.then(() => ({ kind: "streaming" as const })),
    run.then(
      (result) => ({ kind: "result" as const, result }),
      (err: unknown) => ({ kind: "failed" as const, err }),
    ),
  ]);
  if (first.kind === "failed") {
    if (first.err instanceof AskError) return refusal(first.err);
    throw first.err;
  }
  // Not reached (runAsk calls onSources before the model), but never a lost answer.
  if (first.kind === "result") return Response.json(first.result);

  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      for (const frame of queued.splice(0)) ctrl.enqueue(encoder.encode(frame));
    },
    cancel() {
      closed = true;
      abort.abort();
    },
  });
  run.then(
    (result) => {
      send("done", result);
      close();
    },
    (err: unknown) => {
      if (err instanceof AskError) {
        send("error", { error: err.code, ...err.extra });
      } else {
        // As Hono's own handler logs a JSON ask's unexpected error.
        console.error("[ask] streamed ask failed", err);
        send("error", { error: "internal_error" });
      }
      close();
    },
  );
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
