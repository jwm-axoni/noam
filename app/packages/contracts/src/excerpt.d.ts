export { headingText } from "./chunks.js";
export declare const EXCERPT_MAX_CHARS: number;
export declare const PLAIN_LINE_MAX_CHARS: number;
export declare function plainLine(markdown: string): string;
export declare function passageExcerpt(markdown: string, max?: number): string | null;
export declare function excerptBody(excerpt: string | null | undefined): string | null;
