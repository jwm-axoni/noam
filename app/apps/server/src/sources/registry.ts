import { confluenceCloud, confluenceExport } from "./providers/confluence.js";
import type { SourceProvider } from "./types.js";

/** Every source provider the server knows. A new source = one entry here. */
export const PROVIDERS: ReadonlyMap<string, SourceProvider> = new Map(
  [confluenceCloud, confluenceExport].map((p) => [p.id, p]),
);

export function providerFor(id: string): SourceProvider | null {
  return PROVIDERS.get(id) ?? null;
}
