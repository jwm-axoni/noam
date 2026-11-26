/**
 * The defaults of a knowledge base's settings (migration 047), in one place so
 * the sweep's SQL, the settings route and the migration agree. A knowledge
 * base with no settings row follows these.
 */

/** "Re-check pages every 6 months", as days (the sweep counts in days). */
export const KB_DEFAULT_RECHECK_DAYS = 180;
