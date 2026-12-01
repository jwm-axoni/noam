import { describe, expect, it } from "vitest";
import { createHashedEmbedder, hashedEmbedder } from "../src/index/embedders/hashed.js";
import { createLocalEmbedder, LOCAL_MODELS, type LocalModelLoader } from "../src/index/embedders/local.js";
import { createOpenAiEmbedder, endpointProblem, probeDimension } from "../src/index/embedders/openai.js";
import { EmbedderError, type AsyncEmbedder } from "../src/index/embedders/types.js";

/**
 * The embedder contract (issue #201): every adapter, and the hashed test
 * double, passes the same suite. Offline and deterministic: the built-in
 * model runs a stand-in loader and the OpenAI-compatible client talks to an
 * in-process fake endpoint. `NOAM_EMBED_TEST_REAL=1` (with the weights in
 * `NOAM_EMBED_CACHE_DIR`) also runs the suite against the real built-in model.
 */

const bow = createHashedEmbedder({ dim: 384 });

/** A stand-in for transformers.js: bag-of-words vectors of the model's size, counted. */
function standInLoader(): { loader: LocalModelLoader; loads: Array<{ model: string; allowDownload: boolean }> } {
  const loads: Array<{ model: string; allowDownload: boolean }> = [];
  const loader: LocalModelLoader = async (model, opts) => {
    loads.push({ model, allowDownload: opts.allowDownload });
    return async (texts) => bow.embed(texts);
  };
  return { loader, loads };
}

interface FakeCall {
  url: string;
  headers: Record<string, string>;
  body: { model: string; input: string[] };
}

/** An in-process OpenAI-compatible endpoint answering with bag-of-words vectors. */
function fakeEndpoint(opts: { dim?: number; respond?: (call: FakeCall) => Response | Promise<Response> } = {}) {
  const calls: FakeCall[] = [];
  const dim = opts.dim ?? 384;
  const model = createHashedEmbedder({ dim });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FakeCall = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
    };
    calls.push(call);
    if (opts.respond) return opts.respond(call);
    const vectors = await model.embed(call.body.input);
    // Out of order on purpose: the client must sort by index.
    const data = vectors.map((embedding, index) => ({ object: "embedding", index, embedding })).reverse();
    return new Response(JSON.stringify({ object: "list", data, model: call.body.model }), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

const openAi = (fetchFn: typeof fetch, extra: Partial<Parameters<typeof createOpenAiEmbedder>[0]> = {}) =>
  createOpenAiEmbedder({ baseUrl: "https://embed.example.test/v1", model: "text-embed-test", apiKey: "test-embed-key-123456", dim: 384, fetch: fetchFn, ...extra });

const ADAPTERS: Array<[string, () => AsyncEmbedder]> = [
  ["hashed test double", () => hashedEmbedder],
  ["built-in model (stand-in loader)", () => createLocalEmbedder({ loader: standInLoader().loader })],
  ["OpenAI-compatible client (fake endpoint)", () => openAi(fakeEndpoint().fetch)],
];
if (process.env.NOAM_EMBED_TEST_REAL === "1") {
  ADAPTERS.push([
    "built-in model (real weights)",
    () => createLocalEmbedder({ cacheDir: process.env.NOAM_EMBED_CACHE_DIR ?? null, allowDownload: false }),
  ]);
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

describe.each(ADAPTERS)("embedder contract: %s", (_name, make) => {
  it("returns one unit vector of `dim` per text, in order", async () => {
    const e = make();
    const texts = ["Parental leave is sixteen weeks.", "Sick days are unlimited.", "Expenses are filed monthly."];
    const out = await e.embed(texts);
    expect(out).toHaveLength(texts.length);
    for (const v of out) {
      expect(v).toHaveLength(e.dim);
      expect(Math.abs(Math.sqrt(dot(v, v)) - 1)).toBeLessThan(1e-6);
    }
    // In order: each text's vector is its own. (A real model's vector moves
    // a hair with the batch it is padded in, hence 0.99, not 1.)
    const one = await e.embed([texts[1]]);
    expect(dot(one[0], out[1])).toBeGreaterThan(0.99);
    expect(dot(one[0], out[1])).toBeGreaterThan(dot(one[0], out[0]));
  });

  it("an empty batch is [] with no work", async () => {
    expect(await make().embed([])).toEqual([]);
  });

  it("is deterministic, and a paraphrase-free near copy is closer than an unrelated text", async () => {
    const e = make();
    const [a, b, c] = await e.embed([
      "New parents get sixteen weeks of paid leave.",
      "New parents get sixteen weeks of leave, paid.",
      "The quarterly revenue report is due on Friday.",
    ]);
    const [a2] = await e.embed(["New parents get sixteen weeks of paid leave."]);
    expect(dot(a, a2)).toBeGreaterThan(0.99);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  });

  it("names its fingerprint <adapter>:<model>:<dim>", () => {
    const e = make();
    expect(e.id).toBe(`${e.adapter}:${e.model}:${e.dim}`);
    expect(e.isExternal).toBe(e.adapter === "openai");
  });
});

describe("dimension mismatch is refused by every adapter", () => {
  it("built-in model: a runtime answering the wrong size", async () => {
    const loader: LocalModelLoader = async () => async (texts) => texts.map(() => [1, 0, 0]);
    await expect(createLocalEmbedder({ loader }).embed(["x"])).rejects.toMatchObject({ code: "dimension_mismatch" });
  });

  it("OpenAI-compatible: an endpoint answering the wrong size", async () => {
    const e = openAi(fakeEndpoint({ dim: 128 }).fetch);
    await expect(e.embed(["x"])).rejects.toMatchObject({ code: "dimension_mismatch" });
  });

  it("OpenAI-compatible: vectors of mixed sizes, even with no configured size", async () => {
    // The probe learns the size from one vector; then every vector must have it.
    const { fetch } = fakeEndpoint({
      respond: (call) =>
        new Response(
          JSON.stringify({
            data: call.body.input.length === 1 ? [{ index: 0, embedding: [1, 0] }] : [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0, 0] }],
          }),
          { status: 200 },
        ),
    });
    await expect(probeDimension({ baseUrl: "https://e.test/v1", model: "m", fetch })).resolves.toBe(2);
    await expect(openAi(fetch, { dim: 2 }).embed(["a", "b"])).rejects.toMatchObject({ code: "dimension_mismatch" });
  });
});

describe("the built-in model", () => {
  it("loads once and never downloads when downloads are off", async () => {
    const { loader, loads } = standInLoader();
    const e = createLocalEmbedder({ loader, allowDownload: false });
    await e.embed(["a"]);
    await e.embed(["b"]);
    expect(loads).toEqual([{ model: "Xenova/all-MiniLM-L6-v2", allowDownload: false }]);
    expect(e.isExternal).toBe(false);
    expect(e.dim).toBe(LOCAL_MODELS["Xenova/all-MiniLM-L6-v2"].dim);
  });

  it("reports weights missing from an air-gapped cache as model_not_cached, and tries again next time", async () => {
    let attempts = 0;
    const loader: LocalModelLoader = async () => {
      attempts++;
      throw new EmbedderError("model_not_cached");
    };
    const e = createLocalEmbedder({ loader, allowDownload: false });
    await expect(e.embed(["a"])).rejects.toMatchObject({ code: "model_not_cached", retryable: false });
    await expect(e.embed(["a"])).rejects.toMatchObject({ code: "model_not_cached" });
    expect(attempts).toBe(2);
  });

  it("refuses a model that is not one of the built-in ones", () => {
    expect(() => createLocalEmbedder({ model: "someone/huge-model", loader: standInLoader().loader })).toThrow(EmbedderError);
  });
});

describe("the OpenAI-compatible client", () => {
  it("posts the model and texts to <baseUrl>/embeddings with the key as a bearer header", async () => {
    const ep = fakeEndpoint();
    await openAi(ep.fetch, { baseUrl: "https://embed.example.test/v1/" }).embed(["hello", ""]);
    expect(ep.calls).toHaveLength(1);
    expect(ep.calls[0].url).toBe("https://embed.example.test/v1/embeddings");
    expect(ep.calls[0].headers.authorization).toBe("Bearer test-embed-key-123456");
    expect(ep.calls[0].body.model).toBe("text-embed-test");
    // An empty text is sent as one space (endpoints refuse "").
    expect(ep.calls[0].body.input).toEqual(["hello", " "]);
  });

  it("splits big inputs into batches and keeps the order", async () => {
    const ep = fakeEndpoint();
    const texts = Array.from({ length: 7 }, (_, i) => `text number ${i} about topic${i}`);
    const out = await openAi(ep.fetch, { batchSize: 3 }).embed(texts);
    expect(ep.calls.map((c) => c.body.input.length)).toEqual([3, 3, 1]);
    const direct = await createHashedEmbedder({ dim: 384 }).embed(texts);
    out.forEach((v, i) => expect(dot(v, direct[i])).toBeGreaterThan(0.9999));
  });

  it("maps statuses to codes: 429 and 5xx retry, 401/403 and other 4xx do not; no upstream text", async () => {
    const cases: Array<[number, string, boolean]> = [
      [429, "rate_limited", true],
      [500, "unavailable", true],
      [503, "unavailable", true],
      [401, "unauthorized", false],
      [403, "unauthorized", false],
      [400, "bad_request", false],
      [404, "bad_request", false],
    ];
    for (const [status, code, retryable] of cases) {
      const { fetch } = fakeEndpoint({ respond: () => new Response(`upstream said: the text was SECRET PAGE TEXT`, { status }) });
      const err = await openAi(fetch).embed(["SECRET PAGE TEXT"]).catch((e) => e);
      expect(err).toBeInstanceOf(EmbedderError);
      expect(err.code, String(status)).toBe(code);
      expect(err.retryable, String(status)).toBe(retryable);
      expect(err.message).not.toContain("SECRET");
      expect(err.message).not.toContain("test-embed-key");
    }
  });

  it("a network failure or timeout is retryable; a redirect is never followed", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(openAi(down).embed(["a"])).rejects.toMatchObject({ code: "unavailable", retryable: true });
    const hang = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    await expect(openAi(hang, { timeoutMs: 20 }).embed(["a"])).rejects.toMatchObject({ code: "unavailable" });
    let redirect: string | undefined;
    const moved = (async (_: unknown, init?: RequestInit) => {
      redirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    }) as typeof fetch;
    await expect(openAi(moved).embed(["a"])).rejects.toMatchObject({ code: "bad_response" });
    expect(redirect).toBe("manual");
  });

  it("refuses a malformed answer: wrong count, repeated or missing index, non-numbers, zero vector", async () => {
    const answers = [
      { data: [] },
      { data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] },
      { data: [{ index: 0, embedding: [1, 0] }, { index: 2, embedding: [0, 1] }] },
      { data: [{ index: 0, embedding: ["a", "b"] }, { index: 1, embedding: [0, 1] }] },
      { data: [{ index: 0, embedding: [0, 0] }, { index: 1, embedding: [0, 1] }] },
      { nope: true },
    ];
    for (const a of answers) {
      const { fetch } = fakeEndpoint({ respond: () => new Response(JSON.stringify(a), { status: 200 }) });
      await expect(openAi(fetch, { dim: 2 }).embed(["a", "b"]), JSON.stringify(a)).rejects.toMatchObject({ code: "bad_response" });
    }
    const { fetch } = fakeEndpoint({ respond: () => new Response("not json", { status: 200 }) });
    await expect(openAi(fetch).embed(["a"])).rejects.toMatchObject({ code: "bad_response" });
  });

  it("enforces https in production (loopback and ALLOW_INSECURE_HTTP aside), and never credentials or link-local", () => {
    const prod = { production: true, allowInsecureHttp: false };
    const dev = { production: false, allowInsecureHttp: false };
    expect(endpointProblem("https://api.example.com/v1", prod)).toBeNull();
    expect(endpointProblem("http://api.example.com/v1", prod)).toBe("https_required");
    expect(endpointProblem("http://api.example.com/v1", { production: true, allowInsecureHttp: true })).toBeNull();
    expect(endpointProblem("http://localhost:8080/v1", prod)).toBeNull();
    expect(endpointProblem("http://127.0.0.1:11434/v1", prod)).toBeNull();
    expect(endpointProblem("http://embed.internal:8080/v1", dev)).toBeNull();
    expect(endpointProblem("https://user:pass@api.example.com/v1", dev)).toBe("credentials_in_url");
    expect(endpointProblem("http://169.254.169.254/latest", dev)).toBe("link_local_address");
    expect(endpointProblem("http://[fe80::1]/v1", dev)).toBe("link_local_address");
    expect(endpointProblem("ftp://api.example.com", dev)).toBe("invalid_url");
    expect(endpointProblem("https://api.example.com/v1?key=1", dev)).toBe("invalid_url");
    expect(endpointProblem("not a url", dev)).toBe("invalid_url");
  });

  it("does not call an endpoint the rules refuse", async () => {
    const ep = fakeEndpoint();
    const e = openAi(ep.fetch, { baseUrl: "http://api.example.com/v1", production: true });
    await expect(e.embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    expect(ep.calls).toHaveLength(0);
  });
});
