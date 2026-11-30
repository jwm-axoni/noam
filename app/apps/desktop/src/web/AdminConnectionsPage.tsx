import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { AdminTop, Drawer } from "./AdminBits";
import {
  adminConnectionsErrorText,
  aiCards,
  googleEnvBlock,
  keyProblem,
  policyChoices,
  policyConfirm,
  policyNote,
  policySaved,
  signInCards,
  ssoEnvBlock,
  type Card,
  type ConnectionsOverview,
  type PersonalTools,
} from "./adminConnectionsModel";
import { ICON } from "./WebChrome";
import { refreshLocalAskFacts } from "./localAsk";

// Vault settings › Connections (picked option B + "Whose AI people can use"
// option A, docs/design/connections/). One read, `GET …/connections`; every
// word and decision is in the pure adminConnectionsModel.ts.

type Load = { kind: "loading" } | { kind: "ready"; data: ConnectionsOverview } | { kind: "error"; text: string };
type DrawerKind = "sso" | "google" | "key";

const errorOf = (err: unknown) =>
  adminConnectionsErrorText(
    err instanceof ApiError ? err.status : null,
    err instanceof ApiError ? ((err.body as { code?: string } | undefined)?.code ?? undefined) : undefined,
  );

export function AdminConnectionsPage({
  api,
  orgId,
  workspaceName,
  onOpenPage,
}: {
  api: ApiClient;
  orgId: string;
  workspaceName: string;
  onOpenPage: (page: "groups" | "service") => void;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [drawer, setDrawer] = useState<DrawerKind | null>(null);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await api.connectionsOverview(orgId);
      if (mine === seq.current) setLoad({ kind: "ready", data });
    } catch (err) {
      if (mine === seq.current) setLoad({ kind: "error", text: errorOf(err) });
    }
  }, [api, orgId]);
  useEffect(() => {
    setLoad({ kind: "loading" });
    void reload();
  }, [reload]);
  const replace = (data: ConnectionsOverview) => {
    seq.current++;
    setLoad({ kind: "ready", data });
  };

  const now = useMemo(() => Date.now(), [load]);
  const data = load.kind === "ready" ? load.data : null;
  const open = (c: Card) => {
    if (!c.action) return;
    if (c.action.kind === "page") onOpenPage(c.action.page);
    else setDrawer(c.action.drawer);
  };
  const where = workspaceName.trim() || "this workspace";

  return (
    <div className="web-features web-admin web-aconn">
      <div className="web-features-main">
        <AdminTop page="Connections" />
        <h1>Connections</h1>
        <p className="web-features-lede">Everything {where} plugs into, in one place. Pick one to set it up. Only admins see this page.</p>
        {load.kind === "loading" && <p className="web-features-muted">Loading…</p>}
        {load.kind === "error" && (
          <p className="web-features-muted" role="alert">
            {load.text}{" "}
            <button type="button" className="web-admin-link" onClick={() => void reload()}>
              Try again
            </button>
          </p>
        )}
        {data && (
          <>
            <h2 className="web-aconn-kicker">Sign-in and people</h2>
            <div className="web-aconn-grid">
              {signInCards(data, now).map((c) => (
                <ConnCard key={c.id} card={c} onAct={() => open(c)} />
              ))}
            </div>
            <h2 className="web-aconn-kicker">AI</h2>
            <div className="web-aconn-grid">
              {aiCards(data).map((c) => (
                <ConnCard key={c.id} card={c} onAct={() => open(c)} />
              ))}
            </div>
            <PolicyCard api={api} orgId={orgId} where={where} data={data} onSaved={replace} />
          </>
        )}
      </div>
      {data && drawer === "sso" && <SsoDrawer data={data} onClose={() => setDrawer(null)} onOpenSync={() => { setDrawer(null); onOpenPage("groups"); }} />}
      {data && drawer === "google" && <GoogleDrawer data={data} onClose={() => setDrawer(null)} />}
      {data && drawer === "key" && <KeyDrawer api={api} orgId={orgId} data={data} onSaved={replace} onClose={() => setDrawer(null)} />}
    </div>
  );
}

function ConnCard({ card, onAct }: { card: Card; onAct: () => void }) {
  return (
    <section className="web-aconn-card" aria-label={card.title}>
      <div className="web-aconn-card-top">
        <span className="web-conn-badge" aria-hidden="true">
          {card.badge}
        </span>
        <div className="web-conn-text">
          <div className="web-conn-name">{card.title}</div>
          <div className="web-features-muted">{card.sub}</div>
        </div>
        {card.pill && <span className={`web-admin-pill${card.pill.tone === "plain" ? "" : ` is-${card.pill.tone}`}`}>{card.pill.text}</span>}
      </div>
      {card.action && (
        <button
          type="button"
          className={`web-btn is-sm${card.action.kind === "drawer" && card.action.soft ? " primary-soft" : ""}`}
          onClick={onAct}
        >
          {card.action.label}
        </button>
      )}
    </section>
  );
}

function PolicyCard({
  api,
  orgId,
  where,
  data,
  onSaved,
}: {
  api: ApiClient;
  orgId: string;
  where: string;
  data: ConnectionsOverview;
  onSaved: (data: ConnectionsOverview) => void;
}) {
  const saved = data.ai.personalTools;
  const [pick, setPick] = useState<PersonalTools>(saved);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => setPick(saved), [saved]);
  const dirty = pick !== saved;

  const [fresh, setFresh] = useState<ConnectionsOverview | null>(null);
  const askConfirm = async () => {
    setBusy(true);
    setStatus(null);
    try {
      setFresh(await api.connectionsOverview(orgId));
    } catch {
      setFresh(null);
    } finally {
      setBusy(false);
      setConfirming(true);
    }
  };

  const save = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const r = await api.setPersonalTools(orgId, pick);
      refreshLocalAskFacts();
      onSaved(r.overview);
      setConfirming(false);
      setStatus({ text: policySaved(pick, r.signedOut), error: false });
    } catch (err) {
      setStatus({ text: errorOf(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="web-admin-card web-aconn-policy" aria-labelledby="aconn-policy">
        <div className="web-admin-head">
          <h2 id="aconn-policy">Whose AI people can use</h2>
          <span className="web-features-muted web-aconn-applies">Applies to everyone in {where}</span>
        </div>
        <div role="radiogroup" aria-labelledby="aconn-policy">
          {policyChoices().map((c) => (
            <label key={c.value} className={`web-aconn-choice${pick === c.value ? " is-on" : ""}`}>
              <input
                type="radio"
                name="aconn-policy"
                value={c.value}
                checked={pick === c.value}
                disabled={busy}
                onChange={() => {
                  setPick(c.value);
                  setConfirming(false);
                  setStatus(null);
                }}
              />
              <span>
                <span className="web-conn-name">{c.title}</span>
                <span className="web-features-muted">{c.body}</span>
              </span>
            </label>
          ))}
        </div>
        {confirming && (
          <div className="web-admin-confirm is-danger web-aconn-confirm" role="group" aria-label="Confirm switch">
            <span>{policyConfirm(fresh ?? data)}</span>
            {status?.error && (
              <span className="web-features-muted web-conn-error" role="alert">
                {status.text}
              </span>
            )}
            <div className="web-aconn-actions">
              <button type="button" className="web-btn" disabled={busy} onClick={() => { setConfirming(false); setStatus(null); }}>
                Cancel
              </button>
              <button type="button" className="web-btn primary-soft" disabled={busy} onClick={() => void save()}>
                {busy ? "Switching…" : "Switch to the company's AI only"}
              </button>
            </div>
          </div>
        )}
        {!confirming && (
          <div className="web-aconn-actions web-aconn-foot">
            {status && (
              <span className={`web-features-muted${status.error ? " web-conn-error" : ""}`} role={status.error ? "alert" : "status"}>
                {status.text}
              </span>
            )}
            <button type="button" className="web-btn" disabled={!dirty || busy} onClick={() => { setPick(saved); setStatus(null); }}>
              Cancel
            </button>
            <button
              type="button"
              className="web-btn primary-soft"
              disabled={!dirty || busy}
              onClick={() => void (pick === "company_only" ? askConfirm() : save())}
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        )}
      </section>
      <p className="web-aconn-note">{policyNote(data)}</p>
    </>
  );
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="web-conn-code web-aconn-copy">
      <code>
        {label && <span className="web-aconn-copy-label">{label} · </span>}
        {value}
      </code>
      <button
        type="button"
        className="web-btn web-conn-copy"
        aria-label={`Copy ${label || "this"}`}
        onClick={() =>
          void navigator.clipboard.writeText(value).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            },
            () => setCopied(false),
          )
        }
      >
        {ICON.copy}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

function Step({ n, done, title, children }: { n: number; done?: boolean; title: string; children: ReactNode }) {
  return (
    <li className="web-aconn-step">
      <span className={`web-aconn-step-n${done ? " is-done" : ""}`} aria-hidden="true">
        {done ? ICON.check : n}
      </span>
      <div>
        <h3>{title}</h3>
        {children}
      </div>
    </li>
  );
}

function SsoDrawer({ data, onClose, onOpenSync }: { data: ConnectionsOverview; onClose: () => void; onOpenSync: () => void }) {
  const { sso } = data.signIn;
  return (
    <Drawer
      title={sso.on ? `${sso.name || "Company sign-in"}` : "Connect your company sign-in"}
      icon={<span aria-hidden="true">{(sso.name || "S").slice(0, 1).toUpperCase()}</span>}
      badge={sso.on ? <span className="web-admin-pill is-green">On</span> : undefined}
      onClose={onClose}
      footer={
        <button type="button" className="web-btn" onClick={onClose}>
          Done
        </button>
      }
    >
      <p className="web-features-muted">
        {sso.on
          ? `People sign in with ${sso.name || "your identity provider"}${sso.issuer ? ` (${sso.issuer})` : ""}.`
          : "Three steps. Works with Okta, Microsoft Entra ID or any OpenID Connect provider."}
      </p>
      <ol className="web-aconn-steps">
        <Step n={1} done={sso.on} title="Make an app in your identity provider">
          <p className="web-features-muted">An OpenID Connect web application. Paste these two:</p>
          <CopyLine label="Sign-in redirect" value={sso.redirectUrl} />
          <CopyLine label="Initiate login (tile)" value={sso.initiateUrl} />
        </Step>
        <Step n={2} done={sso.on} title="Give the server what it gives you">
          <p className="web-features-muted">
            Your server reads these when it starts, so the secret never passes through this page. Set them where you run Noam, then restart it.
          </p>
          <CopyLine label="" value={ssoEnvBlock()} />
        </Step>
        <Step n={3} title="Test it">
          {sso.on ? (
            <>
              <p className="web-features-muted">
                Open this address in a private window and sign in there. Signing in here would replace your own session, so test with a
                second account.
              </p>
              <CopyLine label="Test sign-in" value={sso.startUrl} />
            </>
          ) : (
            <p className="web-features-muted">Once the server restarts, this card says On and the test address shows here.</p>
          )}
        </Step>
      </ol>
      <p className="web-aconn-note">
        Next: turn on Account sync so people and departments come from it too.{" "}
        <button type="button" className="web-admin-link" onClick={onOpenSync}>
          Set up account sync ›
        </button>
      </p>
    </Drawer>
  );
}

function GoogleDrawer({ data, onClose }: { data: ConnectionsOverview; onClose: () => void }) {
  const { google } = data.signIn;
  return (
    <Drawer
      title={google.on ? "Google Workspace" : "Connect Google Workspace"}
      icon={<span aria-hidden="true">G</span>}
      badge={google.on ? <span className="web-admin-pill is-green">On</span> : undefined}
      onClose={onClose}
      footer={
        <button type="button" className="web-btn" onClick={onClose}>
          Done
        </button>
      }
    >
      <p className="web-features-muted">{google.on ? "People can sign in with their company Google account." : "Two steps in the Google Cloud console."}</p>
      <ol className="web-aconn-steps">
        <Step n={1} done={google.on} title="Make an OAuth client">
          <p className="web-features-muted">APIs and services › Credentials › Create credentials › OAuth client ID › Web application. Add this redirect:</p>
          <CopyLine label="Authorized redirect" value={google.redirectUrl} />
        </Step>
        <Step n={2} done={google.on} title="Give the server what it gives you">
          <p className="web-features-muted">Set these where you run Noam, then restart it.</p>
          <CopyLine label="" value={googleEnvBlock()} />
        </Step>
      </ol>
    </Drawer>
  );
}

function KeyDrawer({
  api,
  orgId,
  data,
  onSaved,
  onClose,
}: {
  api: ApiClient;
  orgId: string;
  data: ConnectionsOverview;
  onSaved: (data: ConnectionsOverview) => void;
  onClose: () => void;
}) {
  const { source, last4 } = data.ai.anthropicKey;
  const [key, setKey] = useState("");
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (next: string | null) => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.setAskKey(orgId, next));
      setKey("");
      setRemoving(false);
      onClose();
    } catch (err) {
      setError(errorOf(err));
    } finally {
      setBusy(false);
    }
  };
  const submit = () => {
    const problem = keyProblem(key);
    if (problem) return setError(problem);
    void run(key.trim());
  };

  return (
    <Drawer
      title={source ? "Anthropic" : "Add an Anthropic API key"}
      icon={<span aria-hidden="true">A</span>}
      badge={
        data.ai.anthropicKey.unreadable ? (
          <span className="web-admin-pill is-amber">Key can't be read</span>
        ) : source ? (
          <span className="web-admin-pill is-green">On</span>
        ) : (
          <span className="web-admin-pill is-amber">Not set up</span>
        )
      }
      onClose={onClose}
      footer={
        source === "server" ? (
          <button type="button" className="web-btn" onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="web-btn" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="web-btn primary-soft" disabled={busy || !key.trim()} onClick={submit}>
              {busy ? "Saving…" : source ? "Replace key" : "Save key"}
            </button>
          </>
        )
      }
    >
      <p className="web-features-muted">The Ask on every page runs on this key, on {data.ai.model}. People never see it.</p>
      {source === "server" ? (
        <p className="web-aconn-note">This server sets its own key, which always wins. To change it, change ASK_ANTHROPIC_API_KEY where you run Noam.</p>
      ) : (
        <>
          {source === "workspace" && (
            <div className="web-aconn-keyrow">
              <span>
                Key ending <code>{last4 ?? "????"}</code>
              </span>
              {!removing ? (
                <button type="button" className="web-btn is-sm web-admin-danger" disabled={busy} onClick={() => setRemoving(true)}>
                  Remove key
                </button>
              ) : (
                <span className="web-aconn-actions">
                  <span className="web-features-muted">The Ask stops working until a key is added again.</span>
                  <button type="button" className="web-btn is-sm" disabled={busy} onClick={() => setRemoving(false)}>
                    Keep it
                  </button>
                  <button type="button" className="web-btn is-sm web-admin-danger" disabled={busy} onClick={() => void run(null)}>
                    Remove
                  </button>
                </span>
              )}
            </div>
          )}
          <label className="web-aconn-field">
            <span className="web-conn-name">{source ? "New API key" : "API key"}</span>
            <input
              className="web-admin-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-…"
              value={key}
              disabled={busy}
              onChange={(e) => {
                setKey(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </label>
          <p className="web-features-muted">Stored encrypted. Nobody can read it back, admins included.</p>
        </>
      )}
      {error && (
        <p className="web-features-muted web-conn-error" role="alert">
          {error}
        </p>
      )}
    </Drawer>
  );
}
