export interface CoverPreset {
  /** What a page stores after `preset:`. */
  readonly id: string;
  readonly label: string;
  readonly group: "colors" | "gradients" | "patterns";
  /** A CSS `background` value (constant, never user data). */
  readonly background: string;
  /** Light text reads on it. */
  readonly dark?: boolean;
  /**
   * One of the desktop's original four: still drawn wherever a page stores
   * it, but left out of the web gallery (the picked mockup's set).
   */
  readonly legacy?: boolean;
}
export declare const COVER_PRESETS: readonly CoverPreset[];
export declare function coverPreset(id: unknown): CoverPreset | null;
export declare function coverPresetFromValue(value: unknown): CoverPreset | null;
