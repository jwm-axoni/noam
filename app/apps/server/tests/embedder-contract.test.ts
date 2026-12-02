import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHashedEmbedder, hashedEmbedder } from "../src/index/embedders/hashed.js";
import { createLocalEmbedder, LOCAL_MODELS, transformersLoader, type LocalModelLoader } from "../src/index/embedders/local.js";
import {
  addressClass,
  createOpenAiEmbedder,
  endpointProblem,
  probeDimension,
  type PinnedPost,
} from "../src/index/embedders/openai.js";
import { checkedVectors, EmbedderError, endpointKey, type AsyncEmbedder } from "../src/index/embedders/types.js";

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

/** A resolver answering one public address (documentation-free, never dialled: the transport is faked). */
const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const openAi = (fetchFn: typeof fetch, extra: Partial<Parameters<typeof createOpenAiEmbedder>[0]> = {}) =>
  createOpenAiEmbedder({
    baseUrl: "https://embed.example.test/v1",
    model: "text-embed-test",
    apiKey: "test-embed-key-123456",
    dim: 384,
    fetch: fetchFn,
    lookup: publicLookup,
    ...extra,
  });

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

  it("names its fingerprint <adapter>:<model>:<dim>, and an endpoint's with @<endpoint>", () => {
    const e = make();
    expect(e.id).toBe(
      e.adapter === "openai"
        ? `${e.adapter}:${e.model}:${e.dim}@${endpointKey("https://embed.example.test/v1")}`
        : `${e.adapter}:${e.model}:${e.dim}`,
    );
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
    await expect(probeDimension({ baseUrl: "https://e.test/v1", model: "m", fetch, lookup: publicLookup })).resolves.toBe(2);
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

  it("enforces https in production (ALLOW_INSECURE_HTTP aside), and never credentials, link-local or metadata", () => {
    const prod = { production: true, allowInsecureHttp: false, allowPrivateNetworks: false };
    const dev = { production: false, allowInsecureHttp: false, allowPrivateNetworks: false };
    const selfHost = { production: true, allowInsecureHttp: false, allowPrivateNetworks: true };
    expect(endpointProblem("https://api.example.com/v1", prod)).toBeNull();
    expect(endpointProblem("http://api.example.com/v1", prod)).toBe("https_required");
    expect(endpointProblem("http://api.example.com/v1", { ...prod, allowInsecureHttp: true })).toBeNull();
    // Loopback: the developer's own machine outside production; in production only for a self-host that says so.
    expect(endpointProblem("http://localhost:8080/v1", dev)).toBeNull();
    expect(endpointProblem("http://127.0.0.1:11434/v1", dev)).toBeNull();
    expect(endpointProblem("http://localhost:8080/v1", prod)).toBe("private_address");
    expect(endpointProblem("http://127.0.0.1:11434/v1", prod)).toBe("private_address");
    expect(endpointProblem("http://127.0.0.1:11434/v1", selfHost)).toBeNull();
    // Private networks, in any spelling: only with EMBEDDINGS_ALLOW_PRIVATE_NETWORKS.
    for (const host of ["10.1.2.3", "172.16.0.9", "172.31.255.1", "192.168.1.20", "100.64.0.1", "[fc00::1]", "[fd12:3456::1]", "[::ffff:10.0.0.1]", "[::ffff:192.168.0.1]"]) {
      expect(endpointProblem(`https://${host}/v1`, dev), host).toBe("private_address");
      expect(endpointProblem(`https://${host}/v1`, selfHost), host).toBeNull();
    }
    // Link-local and cloud metadata: refused whatever the switches say.
    for (const host of ["169.254.169.254", "169.254.0.1", "[fe80::1]", "[::ffff:169.254.169.254]", "[::ffff:a9fe:a9fe]", "0.0.0.0", "[::]", "224.0.0.1"]) {
      expect(endpointProblem(`http://${host}/v1`, dev), host).toBe("link_local_address");
      expect(endpointProblem(`http://${host}/v1`, { ...selfHost, allowInsecureHttp: true }), host).toBe("link_local_address");
    }
    expect(endpointProblem("http://embed.internal:8080/v1", dev)).toBeNull();
    expect(endpointProblem("https://user:pass@api.example.com/v1", dev)).toBe("credentials_in_url");
    expect(endpointProblem("ftp://api.example.com", dev)).toBe("invalid_url");
    expect(endpointProblem("https://api.example.com/v1?key=1", dev)).toBe("invalid_url");
    expect(endpointProblem("not a url", dev)).toBe("invalid_url");
  });

  it("refuses a base URL carrying a query or fragment, even an empty one (`/embeddings` would land in it)", async () => {
    const dev = { production: false, allowInsecureHttp: false, allowPrivateNetworks: false };
    for (const raw of [
      "https://api.example.com/v1#",
      "https://api.example.com/v1?",
      "https://api.example.com/v1#frag",
      "https://api.example.com/v1?foo=bar",
      "https://api.example.com/v1/?#",
    ]) {
      expect(endpointProblem(raw, dev), raw).toBe("invalid_url");
    }
    // And nothing is ever sent to one: the request re-checks the address.
    const { fetch, calls } = fakeEndpoint();
    await expect(openAi(fetch, { baseUrl: "https://embed.example.test/v1#" }).embed(["a"])).rejects.toMatchObject({
      code: "invalid_endpoint",
    });
    expect(calls).toHaveLength(0);
  });

  it("says how many texts one request carries, and never sends more than that per request", async () => {
    const { fetch, calls } = fakeEndpoint();
    const e = openAi(fetch, { batchSize: 2 });
    expect(e.maxBatchSize).toBe(2);
    await e.embed(["a", "b", "c", "d", "e"]);
    expect(calls.map((c) => c.body.input.length)).toEqual([2, 2, 1]);
  });

  it("classifies every spelling of an address", () => {
    expect(addressClass("8.8.8.8")).toBe("public");
    expect(addressClass("2606:4700:4700::1111")).toBe("public");
    expect(addressClass("127.0.0.1")).toBe("loopback");
    expect(addressClass("::1")).toBe("loopback");
    expect(addressClass("::ffff:127.0.0.1")).toBe("loopback");
    expect(addressClass("10.0.0.1")).toBe("private");
    expect(addressClass("::ffff:10.0.0.1")).toBe("private");
    expect(addressClass("fd00::1")).toBe("private");
    expect(addressClass("169.254.169.254")).toBe("blocked");
    expect(addressClass("::ffff:169.254.169.254")).toBe("blocked");
    expect(addressClass("fe80::1%en0")).toBe("blocked");
    expect(addressClass("not an ip")).toBe("blocked");
  });

  it("checks what a NAME resolves to, every answer, and connects only to the address it checked", async () => {
    const answers: Record<string, Array<{ address: string; family: number }>> = {
      "metadata.example.test": [{ address: "169.254.169.254", family: 4 }],
      "lan.example.test": [{ address: "10.0.0.7", family: 4 }],
      "mixed.example.test": [
        { address: "93.184.216.34", family: 4 },
        { address: "::ffff:169.254.169.254", family: 6 },
      ],
      "ok.example.test": [{ address: "93.184.216.34", family: 4 }],
    };
    const lookup = async (host: string) => answers[host] ?? [];
    const dialled: Array<{ host: string; address: string }> = [];
    const post: PinnedPost = async (r) => {
      dialled.push({ host: r.url.hostname, address: r.pinned.address });
      const body = JSON.parse(r.body) as { input: string[] };
      const vectors = await createHashedEmbedder({ dim: 8 }).embed(body.input);
      return { status: 200, text: JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }) };
    };
    const at = (host: string, allowPrivateNetworks = false) =>
      createOpenAiEmbedder({ baseUrl: `https://${host}/v1`, model: "m", dim: 8, lookup, post, allowPrivateNetworks, production: true });
    // DNS rebinding toward metadata, a private answer, or one bad answer among good ones: nothing is sent.
    await expect(at("metadata.example.test").embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    await expect(at("metadata.example.test", true).embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    await expect(at("lan.example.test").embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    await expect(at("mixed.example.test").embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    await expect(at("nowhere.example.test").embed(["a"])).rejects.toMatchObject({ code: "unavailable" });
    expect(dialled).toEqual([]);
    // A self-hosted server on the LAN, when the server allows it; and a public one. Each dialled at the checked address.
    await at("lan.example.test", true).embed(["a"]);
    await at("ok.example.test").embed(["a"]);
    expect(dialled).toEqual([
      { host: "lan.example.test", address: "10.0.0.7" },
      { host: "ok.example.test", address: "93.184.216.34" },
    ]);
  });

  it("does not call an endpoint the rules refuse", async () => {
    const ep = fakeEndpoint();
    const e = openAi(ep.fetch, { baseUrl: "http://api.example.com/v1", production: true, allowPrivateNetworks: false });
    await expect(e.embed(["a"])).rejects.toMatchObject({ code: "invalid_endpoint" });
    expect(ep.calls).toHaveLength(0);
  });
});

describe("strict vector checks", () => {
  it("refuses null, strings, booleans, NaN and Infinity instead of coercing them", () => {
    for (const bad of [[null, 1, 0], ["1", 0, 0], [true, 0, 0], [NaN, 1, 0], [Infinity, 1, 0], [1, undefined, 0]]) {
      expect(() => checkedVectors([bad], 1, 3), JSON.stringify(bad)).toThrow(EmbedderError);
    }
  });

  it("normalizes huge and tiny values without overflow or underflow", () => {
    const [big] = checkedVectors([[1e200, 1e200, 0]], 1, 3);
    expect(big[0]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(big[1]).toBeCloseTo(Math.SQRT1_2, 12);
    const [tiny] = checkedVectors([[1e-200, 0, 1e-200]], 1, 3);
    expect(tiny[0]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(tiny[2]).toBeCloseTo(Math.SQRT1_2, 12);
    const [max] = checkedVectors([[Number.MAX_VALUE, Number.MAX_VALUE]], 1, 2);
    expect(max.every((x) => Number.isFinite(x) && Math.abs(x - Math.SQRT1_2) < 1e-12)).toBe(true);
  });

  it("refuses an all-zero vector", () => {
    expect(() => checkedVectors([[0, 0, 0]], 1, 3)).toThrow(EmbedderError);
    expect(() => checkedVectors([[-0, 0, 0]], 1, 3)).toThrow(EmbedderError);
  });
});

describe.runIf(process.env.NOAM_EMBED_TEST_REAL === "1")("the real built-in model, offline (NOAM_EMBED_TEST_REAL=1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads from a populated cache and reports an empty one as model_not_cached, with every network call refused", async () => {
    const attempts: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => {
      attempts.push(String(u));
      throw new Error("network blocked by the test");
    });
    const cached = createLocalEmbedder({ cacheDir: process.env.NOAM_EMBED_CACHE_DIR ?? null, allowDownload: false, loader: transformersLoader });
    const [v] = await cached.embed(["parental leave is sixteen weeks"]);
    expect(v).toHaveLength(384);
    const empty = mkdtempSync(join(tmpdir(), "noam-empty-model-cache-"));
    const missing = createLocalEmbedder({ cacheDir: empty, allowDownload: false, loader: transformersLoader });
    await expect(missing.embed(["x"])).rejects.toMatchObject({ code: "model_not_cached" });
    expect(attempts).toEqual([]);
  });
});

describe("beforeSend runs right before the request leaves (#239)", () => {
  it("never for a request refused locally, once before the first POST otherwise", async () => {
    const events: string[] = [];
    const endpoint = fakeEndpoint();
    const tracked = (async (...args: Parameters<typeof fetch>) => {
      events.push("post");
      return endpoint.fetch(...args);
    }) as typeof fetch;
    const beforeSend = async () => {
      events.push("beforeSend");
    };
    // The host resolves to a private address: refused before anything is sent.
    const refused = openAi(tracked, { lookup: async () => [{ address: "10.0.0.7", family: 4 }] });
    await expect(refused.embed(["page text"], { beforeSend })).rejects.toMatchObject({ code: "invalid_endpoint" });
    expect(events).toEqual([]);
    // Two requests (one text each): one beforeSend, ahead of the first POST.
    const ok = openAi(tracked, { batchSize: 1 });
    expect((await ok.embed(["one", "two"], { beforeSend })).length).toBe(2);
    expect(events).toEqual(["beforeSend", "post", "post"]);
  });
});
