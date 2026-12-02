import { checkedVectors, EmbedderError, fingerprintOf, type AsyncEmbedder } from "./types.js";

/**
 * The built-in embedding model: a small open model run INSIDE the server
 * process, on CPU, through `@huggingface/transformers` (ONNX runtime). No text
 * leaves the server at inference time, so egress treats it as on-server
 * (`isExternal: false`) and self-hosts work with no key and no outside AI.
 *
 * Weights: read from `cacheDir` (`NOAM_EMBED_CACHE_DIR`). With downloads on
 * (the default) the first use fetches them once from the Hugging Face hub
 * (model files only; no page text is ever sent). An air-gapped server sets
 * `NOAM_EMBED_OFFLINE=on` and copies the model folder into the cache; a model
 * that is not there then fails with `model_not_cached`, never a network call.
 *
 * The loader is injectable so tests run a deterministic stand-in and never
 * load or download real weights.
 */

/** The models an admin can pick as the built-in one, with their vector size. */
export const LOCAL_MODELS: Readonly<Record<string, { dim: number; label: string }>> = {
  "Xenova/all-MiniLM-L6-v2": { dim: 384, label: "all-MiniLM-L6-v2 (English, 23 MB)" },
  "Xenova/bge-small-en-v1.5": { dim: 384, label: "bge-small-en-v1.5 (English, 34 MB)" },
};

export const DEFAULT_LOCAL_MODEL = "Xenova/all-MiniLM-L6-v2";

let runtimeProblem: string | null | undefined;

/**
 * Why this machine cannot run the built-in model, or null. The ONNX runtime
 * ships CPU builds for macOS, Windows and glibc Linux on x64/arm64 only, so a
 * musl Linux (Alpine, the default server image) cannot load it: the admin is
 * told so when they pick it, instead of every embed failing later.
 */
export function localRuntimeProblem(): string | null {
  if (runtimeProblem !== undefined) return runtimeProblem;
  const archOk = process.arch === "x64" || process.arch === "arm64";
  let ok = archOk && ["darwin", "win32", "linux"].includes(process.platform);
  if (ok && process.platform === "linux") {
    const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
    ok = Boolean(header?.glibcVersionRuntime);
  }
  runtimeProblem = ok ? null : "local_model_unsupported";
  return runtimeProblem;
}

/** Texts are cut to this many characters: the model reads at most 512 tokens. */
const MAX_CHARS = 8_000;
/** Texts per forward pass, to bound the runtime's memory. */
const PASS_SIZE = 16;

/** Runs the model over a batch: one vector per text. */
export type FeatureExtractor = (texts: string[]) => Promise<ArrayLike<number>[]>;

export interface LocalLoaderOptions {
  cacheDir: string | null;
  allowDownload: boolean;
}

export type LocalModelLoader = (model: string, opts: LocalLoaderOptions) => Promise<FeatureExtractor>;

/** The real loader: transformers.js, mean-pooled and normalized, on CPU. */
export const transformersLoader: LocalModelLoader = async (model, opts) => {
  let mod: typeof import("@huggingface/transformers");
  try {
    mod = await import("@huggingface/transformers");
  } catch {
    throw new EmbedderError("model_failed");
  }
  // transformers.js decides where to look from its global `env` BEFORE it reads
  // `local_files_only`, so offline must be said there too, or it still asks the
  // hub for `tokenizer_config.json`. The cache's layout (`<model>/<file>`) is
  // the layout of a local model folder, so the cache doubles as one.
  mod.env.allowRemoteModels = opts.allowDownload;
  mod.env.allowLocalModels = true;
  if (opts.cacheDir) {
    mod.env.cacheDir = opts.cacheDir;
    mod.env.localModelPath = opts.cacheDir.endsWith("/") ? opts.cacheDir : `${opts.cacheDir}/`;
  }
  let extractor: Awaited<ReturnType<typeof mod.pipeline<"feature-extraction">>>;
  try {
    extractor = await mod.pipeline("feature-extraction", model, {
      cache_dir: opts.cacheDir ?? undefined,
      local_files_only: !opts.allowDownload,
      dtype: "q8",
      device: "cpu",
    });
  } catch (err) {
    console.error(`[embeddings] could not load the built-in model ${model}:`, (err as Error)?.message ?? err);
    throw new EmbedderError(opts.allowDownload ? "model_failed" : "model_not_cached");
  }
  return async (texts) => {
    const out = await extractor(texts, { pooling: "mean", normalize: true });
    return out.tolist() as number[][];
  };
};

const loaded = new Map<string, Promise<FeatureExtractor>>();

export interface LocalEmbedderOptions {
  model?: string;
  cacheDir?: string | null;
  allowDownload?: boolean;
  loader?: LocalModelLoader;
}

export function createLocalEmbedder(opts: LocalEmbedderOptions = {}): AsyncEmbedder {
  const model = opts.model ?? DEFAULT_LOCAL_MODEL;
  const known = LOCAL_MODELS[model];
  if (!known) throw new EmbedderError("bad_request");
  const loader = opts.loader ?? transformersLoader;
  const loaderOpts: LocalLoaderOptions = { cacheDir: opts.cacheDir ?? null, allowDownload: opts.allowDownload ?? true };
  // One load per (model, cache, download rule) in this process; the real
  // loader is shared, an injected one is the test's own.
  const extractor = (): Promise<FeatureExtractor> => {
    if (opts.loader) return opts.loader(model, loaderOpts);
    const key = `${model}\0${loaderOpts.cacheDir ?? ""}\0${loaderOpts.allowDownload}`;
    let p = loaded.get(key);
    if (!p) {
      p = loader(model, loaderOpts);
      loaded.set(key, p);
      // A failed load is not kept: the admin may copy the weights in and retry.
      p.catch(() => loaded.delete(key));
    }
    return p;
  };
  let mine: Promise<FeatureExtractor> | null = null;
  return {
    id: fingerprintOf("local", model, known.dim),
    adapter: "local",
    model,
    dim: known.dim,
    isExternal: false,
    async embed(texts) {
      if (texts.length === 0) return [];
      mine ??= extractor();
      let run: FeatureExtractor;
      try {
        run = await mine;
      } catch (err) {
        mine = null;
        throw err instanceof EmbedderError ? err : new EmbedderError("model_failed");
      }
      const raw: ArrayLike<number>[] = [];
      for (let i = 0; i < texts.length; i += PASS_SIZE) {
        const pass = texts.slice(i, i + PASS_SIZE).map((t) => t.slice(0, MAX_CHARS));
        let vecs: ArrayLike<number>[];
        try {
          vecs = await run(pass);
        } catch {
          throw new EmbedderError("model_failed");
        }
        if (!Array.isArray(vecs) || vecs.length !== pass.length) throw new EmbedderError("bad_response");
        raw.push(...vecs);
      }
      return checkedVectors(raw.map((v) => Array.from(v)), texts.length, known.dim);
    },
  };
}
