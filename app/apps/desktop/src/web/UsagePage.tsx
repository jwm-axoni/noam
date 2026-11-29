// Settings › Usage (picked option A for the admin view: "one Usage page", mockup
// docs/design/analytics/). Owners and admins see four numbers, active people
// per day, spaces, the most viewed pages and the pages that need attention,
// over the last 7, 30 or 90 days, and can download it all as CSV. Counts only:
// no person is named, and the pages listed are only ones this admin can open
// (the server decides both, `GET /api/orgs/:orgId/usage`).

import { useEffect, useRef, useState } from "react";
import type { ApiClient, UsageReport } from "../lib/api";
import { AdminTop } from "./AdminBits";
import {
  ANALYTICS_DAYS,
  activeShare,
  attentionReason,
  barHeights,
  dayLabel,
  helpfulPercent,
  n,
  pageName,
  usageCsv,
  viewsDelta,
  type AnalyticsDays,
} from "./analyticsModel";

type Load = { status: "loading" } | { status: "ready"; data: UsageReport } | { status: "error"; message: string };

function saveCsv(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function UsagePage({
  api,
  orgId,
  onOpenNote,
}: {
  api: ApiClient;
  orgId: string;
  /** Open a listed page (only when it is in the open vault). */
  onOpenNote?: (vaultId: string, docId: string) => void;
}) {
  const [days, setDays] = useState<AnalyticsDays>(30);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    setLoad({ status: "loading" });
    api.orgUsage(orgId, days).then(
      (data) => mine === seq.current && setLoad({ status: "ready", data }),
      (e) => mine === seq.current && setLoad({ status: "error", message: e instanceof Error ? e.message : "Couldn't load the usage report." }),
    );
  }, [api, orgId, days]);

  const r = load.status === "ready" ? load.data : null;
  const delta = r ? viewsDelta(r.pageViews, r.previousPageViews, r.days) : null;
  const heights = r ? barHeights(r.daily.map((d) => d.people)) : [];
  const pageCell = (p: { vaultId: string; docId: string; relPath: string }) =>
    onOpenNote ? (
      <button type="button" onClick={() => onOpenNote(p.vaultId, p.docId)} title={p.relPath}>
        {pageName(p)}
      </button>
    ) : (
      <span title={p.relPath}>{pageName(p)}</span>
    );

  return (
    <div className="web-features web-admin web-usage">
      <div className="web-features-main">
        <AdminTop
          page="Usage"
          action={
            <div className="web-usage-controls">
              <select id="web-usage-days" aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value) as AnalyticsDays)}>
                {ANALYTICS_DAYS.map((d) => (
                  <option key={d} value={d}>
                    Last {d} days
                  </option>
                ))}
              </select>
              <button type="button" className="web-btn" disabled={!r} onClick={() => r && saveCsv(usageCsv(r), `usage-last-${r.days}-days.csv`)}>
                Download CSV
              </button>
            </div>
          }
        />
        <h1>Usage</h1>
        <p className="web-features-lede">Who is using Noam and which pages help. Counts only, no one is named. Admins only.</p>
        {load.status === "loading" && <p className="web-review-quiet">Loading…</p>}
        {load.status === "error" && (
          <p className="web-features-error" role="alert">
            {load.message}
          </p>
        )}
        {r && (
          <>
            <div className="web-usage-tiles">
              <div className="web-usage-tile">
                <small>Active people</small>
                <b>{n(r.activePeople)}</b>
                <span>{activeShare(r.activePeople, r.members)}</span>
              </div>
              <div className="web-usage-tile">
                <small>Page views</small>
                <b>{n(r.pageViews)}</b>
                <span className={delta?.down ? "is-down" : undefined}>{delta?.text ?? `in the last ${r.days} days`}</span>
              </div>
              <div className="web-usage-tile">
                <small>Pages edited</small>
                <b>{n(r.pagesEdited)}</b>
                <span>
                  by {n(r.editors)} {r.editors === 1 ? "person" : "people"}
                </span>
              </div>
              <div className="web-usage-tile">
                <small>Agent reads</small>
                <b>{n(r.agentReads)}</b>
                <span>
                  from {n(r.agents)} {r.agents === 1 ? "agent" : "agents"}
                </span>
              </div>
            </div>
            <div className="web-usage-grid">
              <section className="web-usage-card" aria-labelledby="web-usage-daily">
                <h2 id="web-usage-daily">Active people per day</h2>
                <div className="web-usage-bars" role="img" aria-label={`Active people per day over the last ${r.days} days`}>
                  {heights.map((h, i) => (
                    <i key={r.daily[i].day} style={{ height: `${h}%` }} title={`${dayLabel(r.daily[i].day)}: ${r.daily[i].people}`} />
                  ))}
                </div>
                {r.daily.length > 0 && (
                  <div className="web-usage-axis" aria-hidden="true">
                    <span>{dayLabel(r.daily[0].day)}</span>
                    <span>Today</span>
                  </div>
                )}
              </section>
              <section className="web-usage-card" aria-labelledby="web-usage-spaces">
                <h2 id="web-usage-spaces">Spaces</h2>
                {r.spaces.length === 0 ? (
                  <p className="web-features-muted">No views yet.</p>
                ) : (
                  <table className="web-usage-table">
                    <thead>
                      <tr>
                        <th>Space</th>
                        <th className="r">People</th>
                        <th className="r">Views</th>
                        <th className="r">Helpful</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.spaces.map((s) => (
                        <tr key={s.name}>
                          <td>{s.name}</td>
                          <td className="r">{n(s.people)}</td>
                          <td className="r">{n(s.views)}</td>
                          <td className="r">{helpfulPercent(s.helpful)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </div>
            <div className="web-usage-grid is-even">
              <section className="web-usage-card" aria-labelledby="web-usage-top">
                <h2 id="web-usage-top">Most viewed pages</h2>
                {r.topPages.length === 0 ? (
                  <p className="web-features-muted">No views yet.</p>
                ) : (
                  <table className="web-usage-table">
                    <thead>
                      <tr>
                        <th>Page</th>
                        <th className="r">People</th>
                        <th className="r">Helpful</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.topPages.map((p) => (
                        <tr key={p.docId}>
                          <td>{pageCell(p)}</td>
                          <td className="r">{n(p.people)}</td>
                          <td className="r">{helpfulPercent(p.helpful)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
              <section className="web-usage-card" aria-labelledby="web-usage-attention">
                <h2 id="web-usage-attention">Needs attention</h2>
                {r.needsAttention.length === 0 ? (
                  <p className="web-features-muted">Nothing needs attention.</p>
                ) : (
                  <table className="web-usage-table">
                    <thead>
                      <tr>
                        <th>Page</th>
                        <th>Why</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.needsAttention.map((p) => (
                        <tr key={`${p.reason}:${p.docId}`}>
                          <td>{pageCell(p)}</td>
                          <td>
                            <span className={`web-usage-pill${p.reason === "not_helpful" ? " is-warn" : ""}`}>{attentionReason(p)}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
