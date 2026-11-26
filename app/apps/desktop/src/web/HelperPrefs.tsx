// "Your helper": one load of the person's prefs per signed-in app, shared by
// everything that draws the helper (the floating mascot, the Ask card, the
// rail) and by both places that edit it (the Personalize window and the Your
// helper page). A save replaces the shared copy with the server's answer, so a
// change shows at once everywhere. Every decision is in the pure `./helperModel`.

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import type { HelperPrefsResponse } from "../lib/askTypes";
import { observeThemeChanges } from "../lib/theme";
import { HELPER_DEFAULTS, fromWire, saveErrorText, toWire, type HelperLoadStatus, type HelperPrefs, type MascotTheme } from "./helperModel";

export type HelperSaveResult = { ok: true } | { ok: false; error: string };

export interface HelperPrefsApi {
  /** What is saved (the defaults while loading, or when the load failed). */
  saved: HelperPrefs;
  /** The server's view of the picked style page, if any. */
  page: HelperPrefsResponse["instructionsPage"] | null;
  status: HelperLoadStatus;
  /** Load the saved copy again (after a failed load). */
  retry: () => void;
  /** One PUT of the whole draft; the answer becomes `saved`. A failure keeps nothing and says why. */
  save: (next: HelperPrefs) => Promise<HelperSaveResult>;
}

const NO_PROVIDER: HelperPrefsApi = {
  saved: HELPER_DEFAULTS,
  page: null,
  status: "ready",
  retry: () => {},
  save: async () => ({ ok: false, error: "Sign in to save your helper." }),
};

const HelperPrefsContext = createContext<HelperPrefsApi>(NO_PROVIDER);

export function HelperPrefsProvider({ api, userId, children }: { api: ApiClient; userId: string; children: ReactNode }) {
  const [state, setState] = useState<{ userId: string; saved: HelperPrefs; page: HelperPrefsApi["page"]; status: HelperPrefsApi["status"] }>(() => ({
    userId,
    saved: HELPER_DEFAULTS,
    page: null,
    status: "loading",
  }));

  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setState({ userId, saved: HELPER_DEFAULTS, page: null, status: "loading" });
    api.getHelperPrefs().then(
      (r) => !cancelled && setState({ userId, saved: fromWire(r), page: r.instructionsPage ?? null, status: "ready" }),
      () => !cancelled && setState({ userId, saved: HELPER_DEFAULTS, page: null, status: "failed" }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, userId, attempt]);

  const save = useCallback(
    async (next: HelperPrefs): Promise<HelperSaveResult> => {
      try {
        const r = await api.putHelperPrefs(toWire(next));
        setState({ userId, saved: fromWire(r), page: r.instructionsPage ?? null, status: "ready" });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof ApiError ? saveErrorText(e.status, e.body) : saveErrorText(0, null) };
      }
    },
    [api, userId],
  );

  const value = useMemo<HelperPrefsApi>(
    () => ({ saved: state.saved, page: state.page, status: state.userId === userId ? state.status : "loading", retry, save }),
    [state, userId, retry, save],
  );
  return <HelperPrefsContext.Provider value={value}>{children}</HelperPrefsContext.Provider>;
}

/** The person's helper prefs; outside the signed-in app, the defaults. */
export function useHelperPrefs(): HelperPrefsApi {
  return useContext(HelperPrefsContext);
}

function themeSnapshot(): string {
  if (typeof document === "undefined") return "|light|";
  const root = document.documentElement;
  return `${root.getAttribute("data-theme-preset") ?? ""}|${root.getAttribute("data-theme") === "dark" ? "dark" : "light"}|${
    root.getAttribute("data-theme-accent") ?? ""
  }`;
}

function subscribeTheme(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  return observeThemeChanges(onChange);
}

/** The theme the mascot's colours depend on, kept current as the person changes it. */
export function useMascotTheme(): MascotTheme {
  const snap = useSyncExternalStore(subscribeTheme, themeSnapshot, () => "|light|");
  return useMemo(() => {
    const [preset, mode, accent] = snap.split("|");
    return { preset: preset || null, mode: mode === "dark" ? "dark" : "light", accent: !!accent };
  }, [snap]);
}
