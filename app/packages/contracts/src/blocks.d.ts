export type BlockKind =
  | "heading"
  | "paragraph"
  | "list"
  | "blockquote"
  | "table"
  | "code"
  | "math"
  | "html"
  | "comment"
  | "hr"
  | "image"
  | "embed";

export interface Block {
  /** The `^id` anchor (without the caret), or null. */
  id: string | null;
  kind: BlockKind;
  startOffset: number;
  /** Exclusive; never includes the line break ending the block's last line. */
  endOffset: number;
  text: string;
  headingLevel?: number;
  /** Headings only: end of the section (next heading of the same or higher level). */
  sectionEndOffset?: number;
}

export interface ParsedBlocks {
  /** BOM + frontmatter (with its closing line break), "" when neither. */
  prefix: string;
  frontmatter: { startOffset: number; endOffset: number; text: string } | null;
  blocks: Block[];
  /** `blocks.length + 1` separators: gaps[n] precedes blocks[n]; the last trails. */
  gaps: string[];
}

export type BlockEmbed =
  | { syntax: "wikilink"; target: string; subpath: string | null; file: boolean }
  | { syntax: "markdown"; url: string; external: boolean };

export interface TextOp {
  index: number;
  deleteLength: number;
  insert: string;
}

export type BlockOp = "replace" | "insert_before" | "insert_after" | "delete";
export type BlockLocator = { index: number; text?: undefined } | { text: string; index?: undefined };

export declare class BlockEditError extends Error {
  readonly code: "not_found" | "ambiguous" | "invalid";
  constructor(code: "not_found" | "ambiguous" | "invalid", message: string);
}

export declare function parseBlocks(text: string): ParsedBlocks;
export declare function serializeBlocks(parsed: ParsedBlocks): string;
export declare function blockEmbeds(block: Block): BlockEmbed[];
export declare function normalizeBlockId(raw: unknown): string;
export declare function findBlock(parsed: ParsedBlocks, id: string): { b: Block; index: number };
export declare function locateBlock(parsed: ParsedBlocks, locator: Partial<{ index: number; text: string }>): { b: Block; index: number };
export declare function planAnchor(
  text: string,
  locator: Partial<{ index: number; text: string }>,
  makeId: () => string,
): { id: string; index: number; created: boolean; ops: TextOp[] };
export declare function planBlockEdit(
  text: string,
  blockId: string,
  op: BlockOp,
  markdown?: string,
): { blockId: string; ops: TextOp[] };
