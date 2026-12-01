import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { pool } from "../../../src/db/pool.js";
import { indexDoc } from "../../../src/index/indexer.js";
import { localEmbedder, setEmbedder, type Embedder } from "../../../src/index/embedder.js";

/**
 * Opt-in: run the eval against a real embedding model instead of the local
 * hashed bag-of-words (`src/index/embedder.ts`), which stays the default and
 * is what CI runs.
 *
 *   RETRIEVAL_EVAL_EMBEDDER=openai            OpenAI's embeddings API, with
 *     OPENAI_API_KEY and RETRIEVAL_EVAL_EMBEDDING_MODEL (text-embedding-3-small)
 *   RETRIEVAL_EVAL_EMBEDDER=./my-embedder.js  a module whose default export (or
 *     `createEmbedder()`) resolves to a {@link BatchEmbedder}
 *
 * The server's `Embedder` is synchronous, so the real model is used through a
 * cache: index once recording every text the indexer embeds, embed those and
 * every query in batches, then index again with an embedder that answers from
 * the cache (and throws on a text it was never given, so nothing quietly falls
 * back to the local vectors).
 *
 * Sending the demo workspace's text to an outside service is the point of
 * this switch; it is synthetic sample content.
 */
export interface BatchEmbedder {
  name: string;
  embedBatch(texts: string[]): Promise<number[][]>;
}

function openAi(): BatchEmbedder {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("RETRIEVAL_EVAL_EMBEDDER=openai needs OPENAI_API_KEY");
  const model = process.env.RETRIEVAL_EVAL_EMBEDDING_MODEL || "text-embedding-3-small";
  return {
    name: `openai:${model}`,
    async embedBatch(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 64) {
        const res = await fetch("https://api.openai.com/v1/embeddings", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          // The API refuses an empty string; a lone space embeds as "nothing".
          body: JSON.stringify({ model, input: texts.slice(i, i + 64).map((t) => t.slice(0, 24_000) || " ") }),
        });
        if (!res.ok) throw new Error(`embeddings API ${res.status}`);
        const body = (await res.json()) as { data: Array<{ index: number; embedding: number[] }> };
        for (const d of [...body.data].sort((a, b) => a.index - b.index)) out.push(d.embedding);
      }
      return out;
    },
  };
}

export async function configuredEmbedder(): Promise<BatchEmbedder | null> {
  const choice = process.env.RETRIEVAL_EVAL_EMBEDDER;
  if (!choice || choice === "local") return null;
  if (choice === "openai") return openAi();
  const mod = (await import(pathToFileURL(resolve(choice)).href)) as {
    default?: BatchEmbedder | (() => Promise<BatchEmbedder>);
    createEmbedder?: () => Promise<BatchEmbedder>;
  };
  const made = mod.createEmbedder ?? mod.default;
  if (!made) throw new Error(`${choice}: export createEmbedder() or a default BatchEmbedder`);
  return typeof made === "function" ? await made() : made;
}

/** Re-index `vaultId` with `real`, so search and the Ask rank by its vectors. */
export async function indexWith(real: BatchEmbedder, vaultId: string, queries: string[]): Promise<void> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL", [vaultId]);
  const seen = new Set<string>(queries);
  const recording: Embedder = {
    dim: localEmbedder.dim,
    embed(text) {
      seen.add(text);
      return localEmbedder.embed(text);
    },
  };
  setEmbedder(recording);
  for (const r of rows) await indexDoc(r.id);
  const texts = [...seen];
  const vectors = await real.embedBatch(texts);
  const cache = new Map(texts.map((t, i) => [t, vectors[i]]));
  setEmbedder({
    dim: vectors[0]?.length ?? 0,
    embed(text) {
      const v = cache.get(text);
      if (!v) throw new Error(`retrieval eval: no ${real.name} vector for a text it was not given`);
      return v;
    },
  });
  for (const r of rows) await indexDoc(r.id);
}

export function restoreLocalEmbedder(): void {
  setEmbedder(localEmbedder);
}
