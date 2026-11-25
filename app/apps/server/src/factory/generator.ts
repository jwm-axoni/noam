/**
 * The generation step of a factory, behind one small interface so a later
 * generator can replace the built-in without touching the queue, the lease, the
 * trace or the publication.
 *
 * The contract a generator must keep:
 *   - It sees ONLY what the worker hands it: the recipe, the request inputs and
 *     the sources already read (as the factory owner, through the resolver). It
 *     never reads notes itself, so it cannot read past the owner's access.
 *   - It returns markdown and nothing else. It writes nothing: the draft row,
 *     the review and the publication are the worker's and the reviewer's.
 *   - It should be deterministic for the same input. The built-in is, which is
 *     what makes a retried attempt produce the same draft as the one it
 *     replaced (the draft is still written at most once, see worker.ts).
 *
 * A generator that calls a model must say so in `model` (null = no model). That
 * is the hook the outbound-egress check will hang on: see `assertEgressAllowed`.
 */

export interface FactorySourceDoc {
  docId: string;
  relPath: string;
  title: string;
  /** sha256 of the live body at read time (same as read_note's `revision`). */
  revision: string;
  approvalStatus: "approved" | "draft" | "none";
  approvedRevision: string | null;
  /** Which text `text` is: the approved text when one exists, else the live text. */
  usedText: "approved" | "live";
  text: string;
}

export interface GenerateInput {
  factory: { id: string; name: string };
  recipe: { version: number; instructions: string; outputTemplate: string };
  inputs: Record<string, string>;
  sources: FactorySourceDoc[];
  /** The request's submission time — NOT "now", so a retry renders the same date. */
  requestedAt: Date;
}

export interface FactoryGenerator {
  /** Stored on the recipe (`factory_recipes.generator`) and on every draft. */
  readonly id: string;
  /**
   * The model this generator sends source text to, or null when it sends
   * nothing anywhere. Required, so a model-backed generator cannot be added
   * without naming what the egress check has to approve.
   */
  readonly model: string | null;
  generate(input: GenerateInput): Promise<string>;
}

export class GeneratorError extends Error {}

/**
 * The outbound-egress gate for model-backed generators.
 *
 * TODO(S3c): route `generator.model` through the instance's egress policy check
 * once it exists. Until then a generator that names a model is refused, so
 * nothing can quietly start sending vault text off the server; the built-in
 * (`model: null`) never reaches the check.
 */
export function assertEgressAllowed(generator: FactoryGenerator): void {
  if (generator.model === null) return;
  throw new GeneratorError(
    `Generator ${generator.id} uses model ${generator.model}, and no egress check is configured on this server`,
  );
}

const EXCERPT_CHARS = 280;

/** The body text a reader would see first: no frontmatter, no leading H1, one line. */
export function excerptOf(markdown: string, max = EXCERPT_CHARS): string {
  let body = markdown.replace(/^﻿/, "");
  const fm = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(body);
  if (fm) body = body.slice(fm[0].length);
  body = body.replace(/^\s*#\s+[^\n]*\n?/, "");
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** `Projects/Alpha.md` → `Alpha`: the basename wikilinks resolve by. */
function linkTarget(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** ISO-8601 week label, e.g. `2026-W48`. */
function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function statusLabel(s: FactorySourceDoc): string {
  if (s.approvalStatus === "approved") return "approved";
  if (s.approvalStatus === "draft") return "approved earlier; live text has changed";
  return "not approved";
}

/**
 * Fill `{{placeholder}}`s. Known: `factory`, `date`, `week`, `instructions`,
 * `source_count`, `sources` (one bullet per source: link, approval status,
 * revision, excerpt), `links` (one wikilink per line) and `inputs.<key>`. An
 * unknown placeholder is left as written, so a typo is visible in the draft
 * (and an eval case can catch it) instead of silently vanishing.
 */
export function renderTemplate(input: GenerateInput): string {
  const sources = input.sources
    .map(
      (s) =>
        `- [[${linkTarget(s.relPath)}]] (${statusLabel(s)}, revision ${s.revision.slice(0, 12)})` +
        (excerptOf(s.text) ? `: ${excerptOf(s.text)}` : ""),
    )
    .join("\n");
  const values: Record<string, string> = {
    factory: input.factory.name,
    date: isoDate(input.requestedAt),
    week: isoWeek(input.requestedAt),
    instructions: input.recipe.instructions,
    source_count: String(input.sources.length),
    sources: sources || "_No sources matched._",
    links: input.sources.map((s) => `[[${linkTarget(s.relPath)}]]`).join("\n"),
  };
  return input.recipe.outputTemplate.replace(
    /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)?)\s*\}\}/g,
    (whole, key: string) => {
      if (key.startsWith("inputs.")) {
        const v = input.inputs[key.slice("inputs.".length)];
        return v === undefined ? whole : v;
      }
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : whole;
    },
  );
}

/**
 * The built-in generator: assembles the recipe's output template from the
 * sources (titles, approved-text excerpts, links). No model, no network, so it
 * runs air-gapped and in tests, and it is deterministic.
 */
export const builtinAssembleGenerator: FactoryGenerator = {
  id: "builtin:assemble",
  model: null,
  async generate(input) {
    const out = renderTemplate(input);
    return out.endsWith("\n") ? out : `${out}\n`;
  },
};

export const BUILTIN_GENERATORS: readonly FactoryGenerator[] = [builtinAssembleGenerator];

export function resolveGenerator(
  id: string,
  generators: readonly FactoryGenerator[] = BUILTIN_GENERATORS,
): FactoryGenerator {
  const g = generators.find((x) => x.id === id);
  if (!g) throw new GeneratorError(`Unknown generator: ${id}`);
  return g;
}
