// Which backend answers in the Ask panel: one of the local agents found on
// this computer, or Claude through the person's own API key.
//
// The pick is a device-local preference (localStorage), like the editor's
// other per-device prefs: it names a CLI on THIS machine, so it must never
// travel with the vault. It is only a preference, never an authority: a
// remembered agent that is no longer installed, or "api" with no key stored,
// falls through to whatever is actually available.

import type { LocalAgentId, LocalAgentInfo } from "../ipc";

export type AskBackendChoice = "api" | LocalAgentId;

export const CHOICE_STORAGE_KEY = "noam.ask.backend";

/** Preferred order when nothing was picked yet. */
const AGENT_ORDER: readonly LocalAgentId[] = ["claude", "codex", "pi"];

function isChoice(v: unknown): v is AskBackendChoice {
  return v === "api" || (AGENT_ORDER as readonly unknown[]).includes(v);
}

export function loadChoice(): AskBackendChoice | null {
  try {
    const v = localStorage.getItem(CHOICE_STORAGE_KEY);
    return isChoice(v) ? v : null;
  } catch {
    return null;
  }
}

export function saveChoice(choice: AskBackendChoice): void {
  try {
    localStorage.setItem(CHOICE_STORAGE_KEY, choice);
  } catch {
    // Private mode or storage off: the pick just isn't remembered.
  }
}

/**
 * The backend to use now. The saved pick wins when it is usable; otherwise a
 * detected agent (Claude Code first) beats the API, because an agent already
 * signed in costs the person nothing to set up. Null means nothing is usable
 * yet and the panel shows its connect screen.
 */
export function resolveChoice(
  saved: AskBackendChoice | null,
  agents: readonly LocalAgentInfo[],
  hasKey: boolean,
): AskBackendChoice | null {
  const installed = new Set(agents.map((a) => a.id));
  if (saved === "api" && hasKey) return "api";
  if (saved && saved !== "api" && installed.has(saved)) return saved;
  const agent = AGENT_ORDER.find((id) => installed.has(id));
  if (agent) return agent;
  return hasKey ? "api" : null;
}
