/**
 * A page's own icon: one built-in outline icon and a colour, kept in the
 * page's frontmatter under the presentation keys the desktop already writes
 * (`noam_presentation_version: 1`, `noam_icon: lucide:<id>`, `noam_icon_color`).
 * Setting it is three minimal span edits planned together (`frontmatter-set.ts`),
 * so every other byte of the note is kept and a frontmatter shape the planner
 * does not model is refused, never rewritten. Clearing it removes the icon and
 * its colour: the page then shows its type's icon again.
 *
 * Pictures and emoji are not offered here (the owner's call: outline icons
 * only); a page that already carries one is simply overwritten by a set.
 */

import type { TextOp } from "../mcp/doc-writer.js";
import { planSetReserved, serializePropertyValue } from "./frontmatter-set.js";

/** The colours a page icon can take: the ids the desktop's item colours use. */
export const PAGE_ICON_COLORS = ["violet", "blue", "teal", "green", "amber", "orange", "rose", "slate"] as const;
export type PageIconColor = (typeof PAGE_ICON_COLORS)[number];

/** An icon name as lucide spells it: lowercase words joined by dashes. */
const ICON_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const PAGE_ICON_ID_MAX = 64;

export class PageIconError extends Error {
  constructor(
    readonly code: "invalid_icon" | "invalid_color",
    message: string,
  ) {
    super(message);
  }
}

export interface PageIconInput {
  /** The icon's name, or null to go back to the type's icon. */
  icon: string | null;
  color: PageIconColor | null;
}

/** Whatever a body or a tool call sent, as a valid choice. Throws {@link PageIconError}. */
export function parsePageIcon(icon: unknown, color: unknown): PageIconInput {
  if (icon !== null && (typeof icon !== "string" || icon.length > PAGE_ICON_ID_MAX || !ICON_ID.test(icon))) {
    throw new PageIconError("invalid_icon", "icon is an icon name like \"shield-check\", or null to clear it");
  }
  if (color !== null && color !== undefined && !(PAGE_ICON_COLORS as readonly unknown[]).includes(color)) {
    throw new PageIconError("invalid_color", `color is one of ${PAGE_ICON_COLORS.join(", ")}, or null`);
  }
  // No icon, no colour: a colour alone would tint an icon the page does not have.
  return { icon: icon as string | null, color: icon === null ? null : ((color ?? null) as PageIconColor | null) };
}

function applyOps(text: string, ops: readonly TextOp[]): string {
  let out = text;
  for (const op of ops) out = out.slice(0, op.index) + op.insert + out.slice(op.index + op.deleteLength);
  return out;
}

/**
 * The ops that give the page this icon (applied in order, each against the
 * text the ones before it left). `[]` when nothing would change.
 */
export function planSetPageIcon(markdown: string, input: PageIconInput): TextOp[] {
  const steps: [key: string, value: string | null, serialized?: string | null][] =
    input.icon === null
      ? [
          ["noam_icon", null],
          ["noam_icon_color", null],
        ]
      : [
          // Readers only honour presentation keys under version 1.
          ["noam_presentation_version", "1"],
          ["noam_icon", `lucide:${input.icon}`, serializePropertyValue(`lucide:${input.icon}`)],
          ["noam_icon_color", input.color],
        ];
  const ops: TextOp[] = [];
  let text = markdown;
  for (const [key, value, serialized] of steps) {
    const step = planSetReserved(text, key, value, serialized === undefined ? value : serialized);
    ops.push(...step);
    text = applyOps(text, step);
  }
  return ops;
}
