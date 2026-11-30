import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Noam version this server reports (Settings > System, /metrics,
 * "Copy for support"): NOAM_VERSION when the deploy sets it, else the
 * desktop app's package version when the source tree is there (dev and the
 * Docker build, which copies apps/desktop), else the server package's.
 */
let cached: string | null = null;
export function serverVersion(): string {
  if (cached) return cached;
  const env = process.env.NOAM_VERSION?.trim();
  if (env) return (cached = env.slice(0, 40));
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../../desktop/package.json", "../../../../desktop/package.json", "../../package.json", "../../../package.json"]) {
    try {
      const v = (JSON.parse(readFileSync(join(here, rel), "utf8")) as { version?: unknown }).version;
      if (typeof v === "string" && v) return (cached = v);
    } catch {
      /* next */
    }
  }
  return (cached = "unknown");
}
