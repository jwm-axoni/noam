import { EMBED_DIM, fnv1a, tokenize } from "../embedder.js";
import { checkedVectors, fingerprintOf, type AsyncEmbedder, type EmbedderAdapter } from "./types.js";

/**
 * The hashed bag-of-words (`embedder.ts localEmbedder`, any size) behind the
 * async contract: deterministic, offline and instant, so it is the test double
 * the worker, the routes and the default eval run with. Never offered to
 * admins. `adapter`/`model` let a test stand it in for a configured embedder
 * (same fingerprint, same size), so nothing real is loaded or called. A text
 * with no word token embeds as a fixed unit vector (bucket 0) rather than the
 * zero vector, which the contract refuses.
 */
export const HASHED_MODEL = "bow-256";

export function createHashedEmbedder(
  opts: { dim?: number; adapter?: EmbedderAdapter; model?: string; isExternal?: boolean; baseUrl?: string | null } = {},
): AsyncEmbedder {
  const dim = opts.dim ?? EMBED_DIM;
  const adapter = opts.adapter ?? "hashed";
  const model = opts.model ?? HASHED_MODEL;
  return {
    id: fingerprintOf(adapter, model, dim, opts.baseUrl),
    adapter,
    model,
    dim,
    isExternal: opts.isExternal ?? false,
    async embed(texts, embedOpts) {
      if (texts.length === 0) return [];
      // A stand-in for an external adapter "sends" here.
      if (opts.isExternal) await embedOpts?.beforeSend?.();
      const raw = texts.map((t) => {
        const v = new Array<number>(dim).fill(0);
        for (const token of tokenize(t)) v[fnv1a(token) % dim] += 1;
        if (!v.some((x) => x !== 0)) v[0] = 1;
        return v;
      });
      return checkedVectors(raw, texts.length, dim);
    },
  };
}

/** `hashed:bow-256:256`: the same vectors as `localEmbedder`. */
export const hashedEmbedder: AsyncEmbedder = createHashedEmbedder();
