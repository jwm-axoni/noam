// "Ask on this Mac": the live choice, the Mac's host (its local CLIs) and the
// hook the Ask surfaces read. A browser tab has no host, so nothing here runs
// there. Every decision is in the pure localAskModel.ts.

import { useEffect, useState, useSyncExternalStore } from "react";
import type { ApiClient } from "../lib/api";
import * as ipc from "../lib/ipc";
import type { LocalAgentId } from "../lib/ipc";
import type { AskBackend } from "../lib/ask/backend";
import { createLocalAgentBackend } from "../lib/ask/localAgents";
import { ASK_WITH_KEY, localAskRoute, parseAskWith, type AskWith, type LocalAskAgent, type LocalAskFacts, type LocalAskRoute } from "./localAskModel";

/** The Mac's local CLIs. Only DesktopWebApp makes one. */
export interface LocalAskHost {
  /** The CLIs found on the login shell's PATH. */
  agents(refresh?: boolean): Promise<LocalAgentId[]>;
  backend(agent: LocalAskAgent): AskBackend;
}

export function tauriLocalAsk(): LocalAskHost {
  return {
    agents: (refresh = false) => ipc.detectLocalAgents(refresh).then((list) => list.map((a) => a.id)),
    backend: (agent) => createLocalAgentBackend(agent),
  };
}

// ---- The device-local choice --------------------------------------------------

const listeners = new Set<() => void>();
let current: AskWith | null = null;

function read(): AskWith {
  try {
    return parseAskWith(localStorage.getItem(ASK_WITH_KEY));
  } catch {
    return "company";
  }
}

export function getAskWith(): AskWith {
  if (current === null) current = read();
  return current;
}

export function setAskWith(next: AskWith): void {
  current = next;
  try {
    localStorage.setItem(ASK_WITH_KEY, next);
  } catch {
    // Kept for this session only.
  }
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAskWith(): AskWith {
  return useSyncExternalStore(subscribe, getAskWith, () => "company" as AskWith);
}

// ---- The facts ------------------------------------------------------------------

/** What the route needs: the choice, the workspace's policy and the CLIs found. Null with no host. */
export function useLocalAskFacts(api: ApiClient, orgId: string | null, host: LocalAskHost | null | undefined, refreshKey = 0): LocalAskFacts | null {
  const choice = useAskWith();
  const [policy, setPolicy] = useState<{ orgId: string; allowed: boolean } | null>(null);
  const [installed, setInstalled] = useState<LocalAgentId[] | null>(null);
  const wanted = !!host && !!orgId;
  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    host.agents(refreshKey > 0).then(
      (ids) => !cancelled && setInstalled(ids),
      () => !cancelled && setInstalled([]),
    );
    return () => {
      cancelled = true;
    };
  }, [host, refreshKey]);
  useEffect(() => {
    if (!wanted || !orgId) return;
    let cancelled = false;
    // A failed read is treated as "company AI only": the safe side of the policy.
    api.myConnections(orgId).then(
      (d) => !cancelled && setPolicy({ orgId, allowed: d.ownToolsAllowed }),
      () => !cancelled && setPolicy({ orgId, allowed: false }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, wanted, refreshKey]);
  if (!host || !orgId) return null;
  return { choice, ownToolsAllowed: policy && policy.orgId === orgId ? policy.allowed : null, installed };
}

export function useLocalAskRoute(api: ApiClient, orgId: string | null, host: LocalAskHost | null | undefined): LocalAskRoute {
  const facts = useLocalAskFacts(api, orgId, host);
  return facts ? localAskRoute(facts) : { kind: "company" };
}
