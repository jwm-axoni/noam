export declare const CHUNKER_VERSION: number;
export declare const CHUNK_MAX_TOKENS: number;
export declare const CHUNK_OVERLAP_TOKENS: number;
export declare const HEADING_SEPARATOR: string;

export interface ChunkMetadata {
  /** The first frontmatter `type`, or null. */
  type: string | null;
  types: string[];
  /** Frontmatter `tags`, without a leading `#`. */
  tags: string[];
  aliases: string[];
}

export interface Chunk {
  /** `b:<^id>` when the chunk holds a block with an anchor, else `h:<hash>`; unique per note. */
  id: string;
  ordinal: number;
  /** The page title (when given) then each heading above the chunk. */
  headingPath: string[];
  /** `headingPath` joined with " › ". */
  heading: string;
  /** The anchor the id is built from, or null. */
  blockId: string | null;
  /** Every `^id` among the chunk's own blocks (the section heading's first). */
  blockIds: string[];
  /** Chunk text (markdown, anchors stripped), the overlap from the chunk before included. */
  text: string;
  /** `heading`, a blank line, then `text`: what an embedder should see. */
  embeddingText: string;
  /** Hash of `embeddingText`: an embedding stays valid while this is unchanged. */
  contentHash: string;
  /** Estimated tokens of `text` (characters / 4). */
  tokens: number;
  /** UTF-16 offsets of the chunk's own blocks (not the overlap) in the note. */
  startOffset: number;
  endOffset: number;
}

export interface ChunkedNote {
  metadata: ChunkMetadata;
  chunks: Chunk[];
}

export interface ChunkOptions {
  /** Heads every heading path; never part of a chunk id. */
  title?: string | null;
  maxTokens?: number;
  overlapTokens?: number;
}

export declare function estimateTokens(text: string): number;
export declare function embeddingTextOf(headingPath: string[], text: string): string;
export declare function chunkHash(str: string): string;
export declare function frontmatterMetadata(frontmatterText: string): ChunkMetadata;
export declare function chunkMarkdown(text: string, opts?: ChunkOptions): ChunkedNote;

/** A heading block's text as heading paths name it (markers, closing hashes and `^id` anchors removed). */
export declare function headingText(block: import("./blocks.js").Block): string;

/** One unit a section's chunks are packed from: its span in the page and its text as a chunk holds it. */
export interface SectionUnit {
  start: number;
  end: number;
  text: string;
}

/**
 * The units of the section heading `h` starts (-1: the text above the first heading), as `chunkMarkdown`
 * packs them. `blocks` is `parseBlocks(text).blocks`.
 */
export declare function sectionUnits(
  text: string,
  blocks: ReadonlyArray<import("./blocks.js").Block>,
  h: number,
  opts?: { maxTokens?: number; overlapTokens?: number },
): SectionUnit[];
