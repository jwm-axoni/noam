// Settings › System (picked option B "one System row with tabs", mockups +
// parity list in docs/design/system-health/). Owners and admins see the
// workspace's audit log and the Search index's provider (`SearchIndexTab.tsx`,
// issue #201); the server's health, problems, monitoring set-up and index
// counts need `serverWide` too (`GET …/system/access`: a verified email in
// SYSTEM_ADMIN_EMAILS, or a server holding this one workspace). Every number
// and word comes from the server; the decisions are in the pure `systemModel.ts`.

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApiClient,
  SystemAccess,
  SystemAlerts,
  SystemAuditPage,
  SystemAuditRow,
  SystemMonitoring,
  SystemOverview,
  SystemProblem,
  SystemProblemLevel,
} from "../lib/api";
import { AdminTop, Drawer, OnceToken } from "./AdminBits";
import { SearchIndexTab } from "./SearchIndexTab";
import {
  ALERT_PCTS,
  AUDIT_DAYS,
  PROBLEM_DAYS,
  PROBLEM_KINDS,
  SAMPLE_LOG_LINE,
  ago,
  alertNote,
  attentionLine,
  bars,
  bytes,
  cpuLine,
  dayLabel,
  daysLabel,
  levelLabel,
  memoryLine,
  parseSystemTab,
  pct,
  problemTimes,
  serverWideNote,
  statusWord,
  storageBreakdown,
  storageLine,
  storageSeries,
  tabsFor,
  timesCell,
  uptime,
  whenLabel,
  type SystemTab,
} from "./systemModel";

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

function saveText(text: string, filename: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; message: string };

/** Load once per key; only the newest answer lands. */
function useLoad<T>(fn: () => Promise<T>, deps: readonly unknown[]): [Load<T>, () => void] {
  const [load, setLoad] = useState<Load<T>>({ status: "loading" });
  const seq = useRef(0);
  const [bump, setBump] = useState(0);
  useEffect(() => {
    const mine = ++seq.current;
    setLoad({ status: "loading" });
    fn().then(
      (data) => mine === seq.current && setLoad({ status: "ready", data }),
      (e) => mine === seq.current && setLoad({ status: "error", message: errText(e, "Couldn't load this.") }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, bump]);
  return [load, useCallback(() => setBump((b) => b + 1), [])];
}

function Status({ load }: { load: { status: "loading" } | { status: "error"; message: string } }) {
  return load.status === "loading" ? (
    <p className="web-review-quiet">Loading…</p>
  ) : (
    <p className="web-features-error" role="alert">
      {load.message}
    </p>
  );
}

export function SystemPage({
  api,
  orgId,
  initialSearch = "",
  onTabChange,
  vaultNames = {},
}: {
  api: ApiClient;
  orgId: string;
  /** The workspace's collections by id, for the Search index table. */
  vaultNames?: Readonly<Record<string, string>>;
  /** The page's `?tab=`, read once. */
  initialSearch?: string;
  /** Keep the tab in the address (replace, not push). */
  onTabChange?: (tab: SystemTab) => void;
}) {
  const [accessLoad] = useLoad<SystemAccess>(() => api.systemAccess(orgId), [api, orgId]);
  const access = accessLoad.status === "ready" ? accessLoad.data : null;
  const [picked, setPicked] = useState<SystemTab | null>(null);
  const tab = picked ?? parseSystemTab(initialSearch, access);
  const tabs = tabsFor(access);
  const pick = (t: SystemTab) => {
    setPicked(t);
    onTabChange?.(t);
  };
  const note = access ? serverWideNote(access) : null;

  return (
    <div className="web-features web-admin web-system">
      <div className="web-features-main">
        <AdminTop page="System" />
        <h1>System</h1>
        <p className="web-features-lede">Server health, problems, admin changes and the search index. Admins only.</p>
        {accessLoad.status !== "ready" ? (
          <Status load={accessLoad} />
        ) : (
          <>
            <div className="web-admin-tabs web-system-tabs" role="tablist" aria-label="System">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  id={`web-system-tab-${t.id}`}
                  aria-selected={tab === t.id}
                  aria-controls="web-system-panel"
                  className={tab === t.id ? "is-on" : ""}
                  onClick={() => pick(t.id)}
                >
                  {t.short ? (
                    <>
                      <span className="web-system-tab-long">{t.label}</span>
                      <span className="web-system-tab-short" aria-hidden="true">
                        {t.short}
                      </span>
                    </>
                  ) : (
                    t.label
                  )}
                </button>
              ))}
            </div>
            <div id="web-system-panel" role="tabpanel" aria-labelledby={`web-system-tab-${tab}`} className="web-system-panel">
              {/* The Search index says for itself what a workspace admin can't see there. */}
              {note && tab !== "search" && <p className="web-features-info web-system-note">{note}</p>}
              {tab === "overview" && <OverviewTab api={api} orgId={orgId} onSeeProblems={() => pick("problems")} />}
              {tab === "problems" && <ProblemsTab api={api} orgId={orgId} />}
              {tab === "audit" && <AuditTab api={api} orgId={orgId} />}
              {tab === "monitoring" && <MonitoringTab api={api} orgId={orgId} />}
              {tab === "search" && <SearchIndexTab api={api} orgId={orgId} vaultNames={vaultNames} />}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---- Overview -------------------------------------------------------------

function Bar({ value, warn, label }: { value: number; warn?: boolean; label: string }) {
  return (
    <div className={`web-system-meter${warn ? " is-warn" : ""}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <i style={{ width: `${value}%` }} />
    </div>
  );
}

function Chart({ title, values, days, footer, describe }: { title: string; values: number[]; days: string[]; footer?: string; describe: string }) {
  const heights = bars(values);
  return (
    <section className="web-usage-card web-system-chart" aria-label={title}>
      <h2>{title}</h2>
      {values.length === 0 ? (
        <p className="web-features-muted">No samples yet. The server records one every few minutes.</p>
      ) : (
        <>
          <div className="web-usage-bars" role="img" aria-label={describe}>
            {heights.map((h, i) => (
              <i key={days[i]} style={{ height: `${h}%` }} title={dayLabel(days[i])} />
            ))}
          </div>
          <div className="web-usage-axis" aria-hidden="true">
            <span>{dayLabel(days[0])}</span>
            <span>Today</span>
          </div>
        </>
      )}
      {footer && <p className="web-system-chart-foot">{footer}</p>}
    </section>
  );
}

function OverviewTab({ api, orgId, onSeeProblems }: { api: ApiClient; orgId: string; onSeeProblems: () => void }) {
  const [load] = useLoad<SystemOverview>(() => api.systemOverview(orgId, 30), [api, orgId]);
  if (load.status !== "ready") return <Status load={load} />;
  const o = load.data;
  const line = attentionLine(o);
  const storage = storageLine(o.storage);
  const days = o.history.map((h) => h.day);
  return (
    <>
      {line && (
        <div className={`web-system-banner${line.tone === "bad" ? " is-bad" : ""}`} role="status">
          <span className="web-system-dot" aria-hidden="true" />
          <span className="web-system-banner-text">{line.text}</span>
          <button type="button" className="web-system-link" onClick={onSeeProblems}>
            See problems
          </button>
        </div>
      )}
      <div className="web-usage-tiles web-system-tiles">
        <div className="web-usage-tile">
          <small>Status</small>
          <b className={`web-system-status is-${statusWord(o.status).tone}`}>{statusWord(o.status).text}</b>
          <span>
            Version {o.version} · {uptime(o.uptimeSeconds)}
          </span>
        </div>
        <div className="web-usage-tile">
          <small>CPU</small>
          <b>{Math.round(o.cpu.pct)}%</b>
          <span>{cpuLine(o.cpu)}</span>
          <Bar value={Math.min(100, Math.round(o.cpu.pct))} label="CPU in use" />
        </div>
        <div className="web-usage-tile">
          <small>Memory</small>
          <b>{bytes(o.memory.usedBytes)}</b>
          <span>{memoryLine(o.memory)}</span>
          <Bar value={pct(o.memory.usedBytes, o.memory.limitBytes)} label="Memory in use" />
        </div>
        <div className="web-usage-tile">
          <small>Storage</small>
          <b>{bytes(o.storage.usedBytes)}</b>
          <span className={storage.warn ? "is-warn" : undefined}>{storage.text}</span>
          <Bar value={pct(o.storage.usedBytes, o.storage.limitBytes)} warn={storage.warn} label="Storage used" />
        </div>
      </div>
      <div className="web-usage-grid is-even">
        <Chart
          title="CPU over 30 days"
          values={o.history.map((h) => h.cpuAvg)}
          days={days}
          describe="Average CPU per day"
        />
        <Chart
          title="Storage over 30 days"
          values={storageSeries(o.history)}
          days={days}
          describe="Storage used per day"
          footer={storageBreakdown(o.storage)}
        />
      </div>
    </>
  );
}

// ---- Problems -------------------------------------------------------------

function LevelPill({ level }: { level: SystemProblemLevel }) {
  return <span className={`web-system-pill is-${level}`}>{levelLabel(level)}</span>;
}

function ProblemsTab({ api, orgId }: { api: ApiClient; orgId: string }) {
  const [days, setDays] = useState<number>(7);
  const [level, setLevel] = useState<SystemProblemLevel | null>(null);
  const [load] = useLoad<SystemProblem[]>(() => api.systemProblems(orgId, days, level), [api, orgId, days, level]);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <div className="web-system-filters">
        <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {PROBLEM_DAYS.map((d) => (
            <option key={d} value={d}>
              {daysLabel(d)}
            </option>
          ))}
        </select>
        <select aria-label="Kind" value={level ?? ""} onChange={(e) => setLevel((e.target.value || null) as SystemProblemLevel | null)}>
          {PROBLEM_KINDS.map((k) => (
            <option key={k.label} value={k.id ?? ""}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
      {load.status !== "ready" ? (
        <Status load={load} />
      ) : load.data.length === 0 ? (
        <div className="web-usage-card">
          <p className="web-features-muted">No problems in this period.</p>
        </div>
      ) : (
        <div className="web-usage-card web-system-table-card">
          <table className="web-usage-table web-system-table web-system-problems">
            <thead>
              <tr>
                <th>Problem</th>
                <th>Where</th>
                <th className="r">Times</th>
              </tr>
            </thead>
            <tbody>
              {load.data.map((p) => (
                <tr key={p.id} className={open === p.id ? "is-open" : undefined}>
                  <td>
                    <button type="button" className="web-system-row" onClick={() => setOpen(p.id)}>
                      <LevelPill level={p.level} />
                      <span>{p.title}</span>
                    </button>
                  </td>
                  <td data-label="Where">{p.where}</td>
                  <td className="r" data-label="Times">
                    {timesCell(p)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && <ProblemDrawer api={api} orgId={orgId} id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function ProblemDrawer({ api, orgId, id, onClose }: { api: ApiClient; orgId: string; id: string; onClose: () => void }) {
  const [load] = useLoad(() => api.systemProblem(orgId, id), [api, orgId, id]);
  const [copied, setCopied] = useState(false);
  const [logState, setLogState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const p = load.status === "ready" ? load.data : null;
  const downloadLog = async () => {
    setLogState({ busy: true, error: null });
    try {
      saveText(await api.systemLog(orgId), `noam-log-${today()}.ndjson`, "application/x-ndjson");
      setLogState({ busy: false, error: null });
    } catch (e) {
      setLogState({ busy: false, error: errText(e, "Couldn't download the log.") });
    }
  };
  return (
    <Drawer title={p?.title ?? "Problem"} onClose={onClose}>
      {!p ? (
        load.status === "loading" ? <p className="web-review-quiet">Loading…</p> : <p className="web-features-error" role="alert">{load.status === "error" ? load.message : ""}</p>
      ) : (
        <div className="web-system-drawer">
          <p className="web-system-drawer-sub">
            <LevelPill level={p.level} /> {problemTimes(p)}
          </p>
          <dl className="web-system-kv">
            <div>
              <dt>Where</dt>
              <dd>{p.where}</dd>
            </div>
            {p.hint && (
              <>
                <div>
                  <dt>What it means</dt>
                  <dd>{p.hint.means}</dd>
                </div>
                <div>
                  <dt>Likely fix</dt>
                  <dd>{p.hint.fix}</dd>
                </div>
              </>
            )}
          </dl>
          <h3 className="web-system-eyebrow">For support</h3>
          <pre className="web-system-code" aria-label="Text for support">
            {p.support}
          </pre>
          <div className="web-system-actions">
            <button
              type="button"
              className="web-btn primary-soft"
              onClick={() => void copyText(p.support).then((ok) => setCopied(ok))}
            >
              {copied ? "Copied" : "Copy for support"}
            </button>
            <button type="button" className="web-btn" disabled={logState.busy} onClick={() => void downloadLog()}>
              {logState.busy ? "Downloading…" : "Download last 24h log"}
            </button>
          </div>
          {logState.error && (
            <p className="web-features-error" role="alert">
              {logState.error}
            </p>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ---- Audit log ------------------------------------------------------------

function AuditTab({ api, orgId }: { api: ApiClient; orgId: string }) {
  const [days, setDays] = useState<number>(30);
  const [actor, setActor] = useState<string | null>(null);
  const [area, setArea] = useState<string | null>(null);
  const [load] = useLoad<SystemAuditPage>(() => api.systemAudit(orgId, { days, actor, area }), [api, orgId, days, actor, area]);
  // `gen` changes with every first page, so a Load more answer for an earlier filter is dropped even when its cursor matches.
  const [more, setMore] = useState<{ items: SystemAuditRow[]; cursor: string | null; busy: boolean; gen: number }>({ items: [], cursor: null, busy: false, gen: 0 });
  const [csv, setCsv] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const page = load.status === "ready" ? load.data : null;
  useEffect(() => {
    setMore((m) => ({ items: [], cursor: page?.nextCursor ?? null, busy: false, gen: m.gen + 1 }));
  }, [page]);
  const filter = { days, actor, area };
  const loadMore = async () => {
    if (!more.cursor) return;
    const asked = more.cursor;
    const gen = more.gen;
    setMore((m) => ({ ...m, busy: true }));
    try {
      const next = await api.systemAudit(orgId, filter, asked);
      setMore((m) => (m.gen === gen && m.cursor === asked ? { ...m, items: [...m.items, ...next.items], cursor: next.nextCursor, busy: false } : m));
    } catch {
      setMore((m) => (m.gen === gen ? { ...m, busy: false } : m));
    }
  };
  const download = async () => {
    setCsv({ busy: true, error: null });
    try {
      saveText(await api.systemAuditCsv(orgId, filter), `noam-audit-log-${today()}.csv`, "text/csv;charset=utf-8");
      setCsv({ busy: false, error: null });
    } catch (e) {
      setCsv({ busy: false, error: errText(e, "Couldn't download the audit log.") });
    }
  };
  const rows = page ? [...page.items, ...more.items] : [];
  const now = new Date();
  return (
    <>
      <div className="web-system-filters">
        <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {AUDIT_DAYS.map((d) => (
            <option key={d} value={d}>
              {daysLabel(d)}
            </option>
          ))}
        </select>
        <select aria-label="Who" value={actor ?? ""} onChange={(e) => setActor(e.target.value || null)}>
          <option value="">Anyone</option>
          {(page?.actors ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          {actor && page && !page.actors.some((a) => a.id === actor) && <option value={actor}>Someone</option>}
        </select>
        <select aria-label="Area" value={area ?? ""} onChange={(e) => setArea(e.target.value || null)}>
          <option value="">All areas</option>
          {(page?.areas ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        <button type="button" className="web-btn web-system-push" disabled={csv.busy} onClick={() => void download()}>
          {csv.busy ? "Downloading…" : "Download CSV"}
        </button>
      </div>
      {csv.error && (
        <p className="web-features-error" role="alert">
          {csv.error}
        </p>
      )}
      {load.status !== "ready" ? (
        <Status load={load} />
      ) : rows.length === 0 ? (
        <div className="web-usage-card">
          <p className="web-features-muted">No admin changes in this period.</p>
        </div>
      ) : (
        <div className="web-usage-card web-system-table-card">
          <table className="web-usage-table web-system-table web-system-audit">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>What changed</th>
                <th>Area</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="web-system-when">
                    <time dateTime={r.at} title={new Date(r.at).toLocaleString()}>
                      {whenLabel(r.at, now)}
                    </time>
                  </td>
                  <td className="web-system-who">{r.actor.name}</td>
                  <td className="web-system-what">{r.summary}</td>
                  <td className="web-system-area">
                    <span className="web-usage-pill">{r.areaLabel}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {more.cursor && (
            <div className="web-system-more">
              <button type="button" className="web-btn" disabled={more.busy} onClick={() => void loadMore()}>
                {more.busy ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </div>
      )}
      {page && <p className="web-features-muted web-system-keep">Kept for {page.retentionDays} days. Nobody can edit or delete a row.</p>}
    </>
  );
}

// ---- Connect monitoring ---------------------------------------------------

function MonitoringTab({ api, orgId }: { api: ApiClient; orgId: string }) {
  const [load, reload] = useLoad<SystemMonitoring>(() => api.systemMonitoring(orgId), [api, orgId]);
  const [alertsLoad] = useLoad<SystemAlerts>(() => api.systemAlerts(orgId), [api, orgId]);
  const [alerts, setAlerts] = useState<SystemAlerts | null>(null);
  const [minted, setMinted] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  useEffect(() => {
    if (alertsLoad.status === "ready") setAlerts(alertsLoad.data);
  }, [alertsLoad]);

  const m = load.status === "ready" ? load.data : null;
  const mint = async () => {
    setBusy(true);
    setError(null);
    try {
      const t = await api.mintSystemMetricsToken(orgId, "Monitoring");
      setMinted(t.token);
      reload();
    } catch (e) {
      setError(errText(e, "Couldn't create a token."));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    setError(null);
    try {
      await api.revokeSystemMetricsToken(orgId, id);
      setConfirmRevoke(null);
      reload();
    } catch (e) {
      setError(errText(e, "Couldn't revoke the token."));
    }
  };
  // One save at a time: the server replaces both settings, so overlapping saves could land out of order.
  const [savingAlerts, setSavingAlerts] = useState(false);
  const saveAlerts = async (enabled: boolean, storagePct: number) => {
    if (!alerts || savingAlerts) return;
    const before = alerts;
    setAlerts({ ...alerts, enabled, storagePct });
    setError(null);
    setSavingAlerts(true);
    try {
      setAlerts(await api.setSystemAlerts(orgId, enabled, storagePct));
    } catch (e) {
      setAlerts(before);
      setError(errText(e, "Couldn't save the alert setting."));
    } finally {
      setSavingAlerts(false);
    }
  };
  const alertPcts: number[] = alerts && !ALERT_PCTS.includes(alerts.storagePct as (typeof ALERT_PCTS)[number]) ? [...ALERT_PCTS, alerts.storagePct].sort((a, b) => a - b) : [...ALERT_PCTS];
  const aNote = alerts ? alertNote(alerts) : null;

  return (
    <>
      {error && (
        <p className="web-features-error" role="alert">
          {error}
        </p>
      )}
      <div className="web-usage-grid is-even web-system-cards">
        <section className="web-usage-card web-system-card" aria-labelledby="web-system-metrics">
          <h2 id="web-system-metrics">Metrics for Grafana, Datadog or Prometheus</h2>
          <p className="web-system-p">Point your monitoring at this address. It needs the token below.</p>
          {/* Outside the loaded branch: a failed re-read after minting must not hide the only copy. */}
          {minted && <OnceToken token={minted} onDone={() => setMinted(null)}>Send it as <code>Authorization: Bearer …</code></OnceToken>}
          {!m ? (
            load.status === "error" ? <Status load={load} /> : <p className="web-review-quiet">Loading…</p>
          ) : (
            <>
              <code className="web-system-code web-system-url">{m.metricsUrl}</code>
              <div className="web-system-actions">
                <button type="button" className="web-btn primary-soft" disabled={busy} onClick={() => void mint()}>
                  {busy ? "Creating…" : "Create metrics token"}
                </button>
                <button type="button" className="web-btn" onClick={() => void copyText(m.metricsUrl).then((ok) => setCopied(ok))}>
                  {copied ? "Copied" : "Copy address"}
                </button>
              </div>
              {(m.tokens.length > 0 || m.envTokenSet) && (
                <ul className="web-system-tokens" aria-label="Metrics tokens">
                  {m.envTokenSet && (
                    <li>
                      <span>
                        <b>METRICS_TOKEN</b> <small>set on the server</small>
                      </span>
                    </li>
                  )}
                  {m.tokens.map((t) => (
                    <li key={t.id}>
                      <span>
                        <b>{t.name}</b> <code>{t.prefix}…</code>{" "}
                        <small>{t.lastUsedAt ? `used ${ago(t.lastUsedAt)}` : "not used yet"}</small>
                      </span>
                      {confirmRevoke === t.id ? (
                        <span className="web-system-confirm">
                          <button type="button" className="web-btn web-admin-danger is-sm" onClick={() => void revoke(t.id)}>
                            Revoke
                          </button>
                          <button type="button" className="web-btn is-sm" onClick={() => setConfirmRevoke(null)}>
                            Keep
                          </button>
                        </span>
                      ) : (
                        <button type="button" className="web-admin-link" onClick={() => setConfirmRevoke(t.id)}>
                          Revoke
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="web-system-p">Includes CPU, memory, storage, connected people, request speed and error counts. Never page text or names.</p>
            </>
          )}
        </section>
        <section className="web-usage-card web-system-card" aria-labelledby="web-system-logs">
          <h2 id="web-system-logs">Server logs</h2>
          <p className="web-system-p">The server writes one JSON line per event to its standard output, so Docker, Kubernetes or your log tool picks it up.</p>
          <pre className="web-system-code">{SAMPLE_LOG_LINE}</pre>
          <p className="web-system-p">
            Set LOG_LEVEL to debug, info, warn or error.
            {m ? ` Now ${m.logLevel}, ${m.logFormat === "json" ? "JSON lines" : "readable text"}.` : ""}
          </p>
        </section>
        <section className="web-usage-card web-system-card" aria-labelledby="web-system-alerts">
          <h2 id="web-system-alerts">Alerts</h2>
          <p className="web-system-p">Email admins when the server is unhealthy or storage passes</p>
          {!alerts ? (
            alertsLoad.status === "error" ? <Status load={alertsLoad} /> : <p className="web-review-quiet">Loading…</p>
          ) : (
            <>
              <div className="web-system-actions">
                <select aria-label="Storage alert at" value={alerts.storagePct} disabled={savingAlerts} onChange={(e) => void saveAlerts(alerts.enabled, Number(e.target.value))}>
                  {alertPcts.map((v) => (
                    <option key={v} value={v}>
                      {v}%
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={`web-btn${alerts.enabled ? " primary-soft" : ""}`}
                  aria-pressed={alerts.enabled}
                  disabled={savingAlerts}
                  onClick={() => void saveAlerts(!alerts.enabled, alerts.storagePct)}
                >
                  {alerts.enabled ? "On" : "Off"}
                </button>
              </div>
              {aNote && <p className="web-features-muted web-system-p">{aNote}</p>}
            </>
          )}
        </section>
        <section className="web-usage-card web-system-card" aria-labelledby="web-system-agents">
          <h2 id="web-system-agents">For agents</h2>
          <p className="web-system-p">Agents with an admin token can read the same health, problems and audit log over MCP. Read only.</p>
          <p className="web-features-muted web-system-p">
            Tools: <code>get_system_health</code>, <code>list_system_problems</code>, <code>list_admin_audit</code>.
          </p>
        </section>
      </div>
    </>
  );
}
