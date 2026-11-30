import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import {
  connectionRow,
  connectionsErrorText,
  disconnectQuestion,
  lockedNotice,
  toolSetups,
  type MyConnection,
  type MyConnections,
} from "./myConnectionsModel";
import { ICON } from "./WebChrome";

// Your settings › Connections (picked option B, docs/design/connections/):
// the AI tools connected as this person, and copy-ready setup for new ones.
// Every word is in the pure myConnectionsModel.ts.

type Load = { kind: "loading" } | { kind: "ready"; data: MyConnections } | { kind: "error"; text: string };

const statusOf = (err: unknown): number | null => (err instanceof ApiError ? err.status : null);

export function MyConnectionsPage({ api, orgId, workspaceName = "" }: { api: ApiClient; orgId: string; workspaceName?: string }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await api.myConnections(orgId);
      if (mine === seq.current) setLoad({ kind: "ready", data });
    } catch (err) {
      if (mine === seq.current) setLoad({ kind: "error", text: connectionsErrorText(statusOf(err)) });
    }
  }, [api, orgId]);
  useEffect(() => {
    setLoad({ kind: "loading" });
    void reload();
  }, [reload]);

  const onDisconnected = (data: MyConnections) => {
    seq.current++;
    setLoad({ kind: "ready", data });
  };

  return (
    <div className="web-features web-me web-conn">
      <div className="web-features-main">
        <div className="web-me-col">
          <h1>Connections</h1>
          <p className="web-features-lede">Your own AI tools. They work as you and see only what you can see.</p>
          {load.kind === "loading" && <p className="web-features-muted">Loading…</p>}
          {load.kind === "error" && (
            <p className="web-features-muted" role="alert">
              {load.text}{" "}
              <button type="button" className="web-admin-link" onClick={() => void reload()}>
                Try again
              </button>
            </p>
          )}
          {load.kind === "ready" && (
            <>
              {!load.data.ownToolsAllowed && <LockedNotice workspaceName={workspaceName} />}
              {(load.data.ownToolsAllowed || load.data.connections.length > 0) && (
                <ConnectedCard api={api} orgId={orgId} items={load.data.connections} onChanged={onDisconnected} onGone={() => void reload()} />
              )}
              <AddToolCard mcpUrl={load.data.mcpUrl} locked={!load.data.ownToolsAllowed} lockedRow={lockedNotice(workspaceName).row} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ConnectedCard({
  api,
  orgId,
  items,
  onChanged,
  onGone,
}: {
  api: ApiClient;
  orgId: string;
  items: MyConnection[];
  onChanged: (data: MyConnections) => void;
  onGone: () => void;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();
  const disconnect = async (c: MyConnection) => {
    setBusy(true);
    setError(null);
    try {
      onChanged(await api.disconnectMyConnection(orgId, c.kind, c.id));
      setAsking(null);
    } catch (err) {
      setError(connectionsErrorText(statusOf(err)));
      if (statusOf(err) === 404) onGone();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="web-me-card" aria-labelledby="conn-connected">
      <div className="web-conn-head">
        <h2 id="conn-connected">Connected</h2>
        <span className="web-features-muted">Each one sees only what you can see</span>
      </div>
      {items.length === 0 && <p className="web-features-muted web-conn-empty">Nothing yet. Add a tool below and it shows up here once it signs in.</p>}
      {items.map((c) => {
        const row = connectionRow(c, now);
        const key = `${c.kind}:${c.id}`;
        return (
          <div className="web-conn-row" key={key}>
            <span className="web-conn-badge" aria-hidden="true">{row.badge}</span>
            <div className="web-conn-text">
              <div className="web-conn-name">{row.title}</div>
              <div className="web-features-muted">{row.meta}</div>
              {asking === key && (
                <div className="web-conn-confirm" role="group" aria-label="Confirm disconnect">
                  <span>{disconnectQuestion(c)}</span>
                  <button type="button" className="web-btn" disabled={busy} onClick={() => void disconnect(c)}>
                    {busy ? "Disconnecting…" : "Disconnect"}
                  </button>
                  <button type="button" className="web-admin-link" disabled={busy} onClick={() => setAsking(null)}>
                    Cancel
                  </button>
                </div>
              )}
            </div>
            {asking !== key && (
              <button type="button" className="web-btn" onClick={() => { setError(null); setAsking(key); }}>
                Disconnect
              </button>
            )}
          </div>
        );
      })}
      {error && (
        <p className="web-features-muted web-conn-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function LockedNotice({ workspaceName }: { workspaceName: string }) {
  const n = lockedNotice(workspaceName);
  return (
    <section className="web-me-card web-conn-locked" role="note">
      <span className="web-conn-badge" aria-hidden="true">
        {ICON.lock}
      </span>
      <div className="web-conn-text">
        <div className="web-conn-name">{n.title}</div>
        <div className="web-features-muted">{n.body}</div>
      </div>
    </section>
  );
}

function AddToolCard({ mcpUrl, locked, lockedRow }: { mcpUrl: string; locked: boolean; lockedRow: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 2000);
    } catch {
      setCopied(null);
    }
  };
  return (
    <section className={`web-me-card${locked ? " is-locked" : ""}`} aria-labelledby="conn-add" aria-disabled={locked || undefined}>
      <h2 id="conn-add">Add a tool</h2>
      {(locked ? toolSetups(mcpUrl).filter((t) => t.id !== "other") : toolSetups(mcpUrl)).map((t) => locked ? (
        <div className="web-conn-row" key={t.id}>
          <span className="web-conn-badge" aria-hidden="true">{t.badge}</span>
          <div className="web-conn-text">
            <div className="web-conn-name">{t.name}</div>
            <div className="web-features-muted">{lockedRow}</div>
          </div>
        </div>
      ) : (
        <div className="web-conn-row" key={t.id}>
          <span className="web-conn-badge" aria-hidden="true">{t.badge}</span>
          <div className="web-conn-text">
            <div className="web-conn-name">{t.name}</div>
            <div className="web-features-muted">{t.how}</div>
            <div className="web-conn-code">
              <code>{t.copy}</code>
              <button type="button" className="web-btn web-conn-copy" aria-label={`Copy for ${t.name}`} onClick={() => void copy(t.id, t.copy)}>
                {ICON.copy}
                <span>{copied === t.id ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
