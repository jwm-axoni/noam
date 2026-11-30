// Factory review (picked option B, "Draft as a document"). The sidebar shows
// the factory (what it writes, its recipe, who owns it), New request, and its
// requests in To review / In progress / Done; the page shows one request's
// draft as a document, the trail that produced it, the sources it read (as
// the factory owner), and a footer to approve (publish) or reject. Every
// decision is in the pure `factoryReviewModel.ts`.

import { SHIELD_FILLED } from "./VerifiedShield";
import { useCallback, useEffect, useRef, useState } from "react";
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ApiError, type ApiClient } from "../lib/api";
import type { FactoryInfo, FactoryRequest, FactoryTrace } from "../lib/factoryTypes";
import { createEditorState } from "../lib/editor";
import "../components/editor.css";
import { toast } from "../lib/toast";
import {
  GROUP_LABEL,
  STATUS_PILL,
  canDecide,
  clock,
  draftBody,
  groupRequests,
  inputPairs,
  rejectPlan,
  requestTitle,
  reviewError,
  rowMeta,
  skippedLine,
  sourceLine,
  sourceTitle,
  timeline,
} from "./factoryReviewModel";
import { noteTitles, resolveWikilink } from "./links";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

type Load<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };

export interface FactoryData {
  factory: Load<FactoryInfo>;
  requests: Load<FactoryRequest[]>;
  names: (userId: string | null) => string;
  reload: () => void;
}

/** The factory, its requests (re-read every few seconds while one is running) and member names. */
export function useFactoryData(api: ApiClient, vaultId: string | null, orgId: string | null, factoryId: string | null): FactoryData {
  const [factory, setFactory] = useState<Load<FactoryInfo>>({ status: "loading" });
  const [requests, setRequests] = useState<Load<FactoryRequest[]>>({ status: "loading" });
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const seq = useRef(0);

  useEffect(() => {
    if (!vaultId || !factoryId) return;
    let cancelled = false;
    setFactory({ status: "loading" });
    api.listFactoryInfo(vaultId).then(
      (all) => {
        if (cancelled) return;
        const f = all.find((x) => x.id === factoryId);
        setFactory(f ? { status: "ready", value: f } : { status: "error", message: "This automation isn't one you can open." });
      },
      () => !cancelled && setFactory({ status: "error", message: "Couldn't load this automation. Reload to try again." }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, factoryId]);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api.listMembers(orgId).then(
      (ms) => !cancelled && setNames(new Map(ms.map((m) => [m.userId, m.user?.name || m.user?.email || "Someone"]))),
      () => {
        /* names are a nicety: rows still read without them */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);

  // A different factory starts from "loading", never from the last one's rows.
  useEffect(() => setRequests({ status: "loading" }), [factoryId]);

  useEffect(() => {
    if (!factoryId) return;
    const mine = ++seq.current;
    api.listFactoryRequests(factoryId).then(
      (rows) => mine === seq.current && setRequests({ status: "ready", value: rows }),
      () => mine === seq.current && setRequests((prev) => (prev.status === "ready" ? prev : { status: "error", message: "Couldn't load the requests." })),
    );
  }, [api, factoryId, tick]);

  const busy = requests.status === "ready" && requests.value.some((r) => r.status === "queued" || r.status === "running");
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(reload, 3000);
    return () => window.clearInterval(t);
  }, [busy, reload]);

  const nameOf = useCallback((id: string | null) => (id ? names.get(id) ?? "Someone" : "Someone"), [names]);
  return { factory, requests, names: nameOf, reload };
}

// ---- Sidebar -------------------------------------------------------------------

export function FactorySidebar({
  api,
  data,
  outputLabel,
  selectedId,
  onBack,
  onOpenRequest,
}: {
  api: ApiClient;
  data: FactoryData;
  outputLabel: string;
  selectedId: string | null;
  onBack: () => void;
  onOpenRequest: (requestId: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [title, setTitle] = useState("");
  const [sending, setSending] = useState(false);
  const f = data.factory.status === "ready" ? data.factory.value : null;
  const now = new Date();

  const submit = async () => {
    if (!f || sending) return;
    const t = title.trim();
    if (!t) return;
    setSending(true);
    try {
      const r = await api.submitFactoryRequest(f.id, { title: t }, crypto.randomUUID());
      setAsking(false);
      setTitle("");
      data.reload();
      onOpenRequest(r.id);
    } catch {
      toast("Couldn't send the request. Try again.", "error");
    } finally {
      setSending(false);
    }
  };

  const retry = async (r: FactoryRequest) => {
    if (!f) return;
    try {
      await api.retryFactoryRequest(f.id, r.id);
      data.reload();
    } catch {
      toast("Couldn't retry that request.", "error");
    }
  };

  return (
    <nav className="web-side-nav web-factory-nav" aria-label="Automation">
      <a
        href="#"
        className="web-side-nav-row"
        onClick={(e) => {
          e.preventDefault();
          onBack();
        }}
      >
        <span className="web-settings-back">{ICON.chevron}</span>
        <span>Notes</span>
      </a>
      {data.factory.status === "error" && <p className="web-factory-quiet">{data.factory.message}</p>}
      {f && (
        <div className="web-factory-head">
          <div className="web-factory-name">
            <strong>{f.name}</strong>
            <span className={`web-factory-chip${f.status === "active" ? " is-active" : ""}`}>{f.status === "active" ? "Active" : "Paused"}</span>
          </div>
          <div className="web-factory-sub">Writes to {outputLabel}</div>
          <div className="web-factory-sub">
            {f.pinnedVersion ? `Recipe v${f.pinnedVersion}` : "No recipe yet"} · owner {data.names(f.ownerUserId)}
          </div>
          {f.canSubmit && f.status === "active" && f.pinnedVersion !== null && !asking && (
            <button type="button" className="web-btn web-factory-new" onClick={() => setAsking(true)}>
              {ICON.plus}
              <span>New request</span>
            </button>
          )}
          {asking && (
            <form
              className="web-factory-ask"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <label className="web-me-field">
                <span>What should it be called?</span>
                <input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <div className="web-me-actions">
                <button type="submit" className="web-btn primary-dark" disabled={!title.trim() || sending}>
                  {sending ? "Sending…" : "Send"}
                </button>
                <button
                  type="button"
                  className="web-btn"
                  onClick={() => {
                    setAsking(false);
                    setTitle("");
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
      {f && data.requests.status === "ready" && data.requests.value.length === 0 && <p className="web-factory-quiet">No requests yet.</p>}
      {f &&
        data.requests.status === "ready" &&
        groupRequests(data.requests.value).map(({ group, rows }) =>
          rows.length === 0 ? null : (
            <div key={group} className="web-factory-group">
              <div className="web-side-label">
                {GROUP_LABEL[group]}
                {group === "review" && ` · ${rows.length}`}
              </div>
              {rows.map((r) => {
                const meta = rowMeta(r, data.names, now);
                return (
                  <div key={r.id} className={`web-factory-row${selectedId === r.id ? " is-active" : ""}`}>
                    <button type="button" className="web-factory-row-main" aria-current={selectedId === r.id ? "page" : undefined} onClick={() => onOpenRequest(r.id)}>
                      <span className="web-factory-row-title">{requestTitle(r, f.name)}</span>
                      <span className={`web-factory-row-meta is-${meta.tone}`}>{meta.text}</span>
                    </button>
                    {meta.retry && (
                      <button type="button" className="web-factory-retry" onClick={() => void retry(r)}>
                        Retry
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ),
        )}
    </nav>
  );
}

// ---- The page ----------------------------------------------------------------------

export function FactoryReviewPage({
  api,
  data,
  requestId,
  viewerId,
  outputLabel,
  notes,
  onOpenNote,
  onPublished,
}: {
  api: ApiClient;
  data: FactoryData;
  requestId: string | null;
  viewerId: string;
  outputLabel: string;
  notes: readonly WebTreeNote[];
  onOpenNote: (docId: string) => void;
  onPublished: () => void;
}) {
  const f = data.factory.status === "ready" ? data.factory.value : null;
  const [trace, setTrace] = useState<{ id: string; load: Load<FactoryTrace> } | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  const row = data.requests.status === "ready" ? data.requests.value.find((r) => r.id === requestId) ?? null : null;
  // Re-read the trace whenever the list says this request moved on.
  const rowKey = row ? `${row.status}:${row.attemptCount}:${row.updatedAt}` : "";

  useEffect(() => {
    if (!f || !requestId) return;
    const mine = ++seq.current;
    setTrace((prev) => (prev && prev.id === requestId ? prev : { id: requestId, load: { status: "loading" } }));
    api.getFactoryTrace(f.id, requestId).then(
      (t) => mine === seq.current && setTrace({ id: requestId, load: { status: "ready", value: t } }),
      // A failed re-read keeps what is on screen (and any pending-publish
      // polling), but only for a failure that says nothing about access: a
      // 401/403/404 means this person may no longer see the draft or its
      // sources, so what was on screen goes.
      (err: unknown) =>
        mine === seq.current &&
        setTrace((prev) =>
          prev && prev.id === requestId && prev.load.status === "ready" && !accessRefused(err)
            ? prev
            : { id: requestId, load: { status: "error", message: "Couldn't load this request." } },
        ),
    );
  }, [api, f, requestId, rowKey, tick]);

  // An approval whose body the worker's sweep finishes later leaves the receipt
  // pending: keep re-reading until it is published, then reload the tree so
  // "Open the note" can find the new note.
  const receipt = trace && trace.id === requestId && trace.load.status === "ready" ? trace.load.value.receipt : null;
  const pending = !!receipt && receipt.status !== "published";
  const wasPending = useRef(false);
  useEffect(() => {
    wasPending.current = false;
  }, [requestId]);
  useEffect(() => {
    if (!pending) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 3000);
    return () => window.clearInterval(t);
  }, [pending]);
  useEffect(() => {
    if (pending) wasPending.current = true;
    else if (wasPending.current && receipt?.status === "published") {
      wasPending.current = false;
      onPublished();
    }
  }, [pending, receipt?.status, onPublished]);

  if (data.factory.status === "error") return <div className="web-factory-page web-review-quiet">{data.factory.message}</div>;
  if (!f || data.requests.status === "loading") return <div className="web-factory-page web-review-quiet">Loading…</div>;
  if (!requestId) {
    return (
      <div className="web-factory-page web-review-quiet">
        {data.requests.status === "ready" && data.requests.value.length === 0
          ? f.canSubmit
            ? "No requests yet. Use New request to ask for the first draft."
            : "No requests yet."
          : "Pick a request on the left."}
      </div>
    );
  }
  if (!trace || trace.id !== requestId || trace.load.status === "loading") return <div className="web-factory-page web-review-quiet">Loading…</div>;
  if (trace.load.status === "error") return <div className="web-factory-page web-review-quiet">{trace.load.message}</div>;
  return (
    <RequestView
      key={requestId}
      api={api}
      factory={f}
      trace={trace.load.value}
      names={data.names}
      viewerId={viewerId}
      outputLabel={outputLabel}
      notes={notes}
      onOpenNote={onOpenNote}
      onChanged={(published) => {
        setTick((t) => t + 1);
        data.reload();
        if (published) onPublished();
      }}
    />
  );
}

function RequestView({
  api,
  factory,
  trace,
  names,
  viewerId,
  outputLabel,
  notes,
  onOpenNote,
  onChanged,
}: {
  api: ApiClient;
  factory: FactoryInfo;
  trace: FactoryTrace;
  names: (userId: string | null) => string;
  viewerId: string;
  outputLabel: string;
  notes: readonly WebTreeNote[];
  onOpenNote: (docId: string) => void;
  onChanged: (published: boolean) => void;
}) {
  const r = trace.request;
  const title = requestTitle(r, factory.name);
  const pill = STATUS_PILL[r.status] ?? STATUS_PILL.queued;
  const inputs = inputPairs(r);
  const steps = timeline(trace, names, viewerId);
  const skipped = skippedLine(trace);
  const deciding = canDecide(trace, factory.canReview);
  const [reason, setReason] = useState("");
  const [saveCase, setSaveCase] = useState(true);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: "approve" | "reject") => {
    if (!trace.draft || busy) return;
    setError(null);
    let plan: { reason: string | null; saveCase: boolean } = { reason: null, saveCase: false };
    if (decision === "reject") {
      const p = rejectPlan(reason, saveCase);
      if (!p.ok) {
        setError(p.message);
        return;
      }
      plan = p;
    }
    setBusy(decision);
    try {
      await api.reviewFactoryRequest(factory.id, r.id, {
        decision,
        expectedRevision: trace.draft.revision,
        ...(plan.reason ? { reason: plan.reason } : {}),
      });
      if (decision === "reject" && plan.saveCase) {
        try {
          await api.saveFactoryEvalCase(factory.id, r.id, plan.reason);
        } catch {
          toast("Rejected, but the eval case wasn't saved.", "error");
        }
      }
      toast(decision === "approve" ? `Published to ${outputLabel}.` : plan.saveCase ? "Rejected and kept as an eval case." : "Rejected.");
      onChanged(decision === "approve");
    } catch (e) {
      setError(reviewError(e));
      if ((e as { body?: { code?: string } })?.body?.code === "revision_conflict") onChanged(false);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`web-factory-page${deciding ? " has-footer" : ""}`}>
      <div className="web-factory-scroll">
        <div className="web-factory-doc">
          <h1>{title}</h1>
          <dl className="web-factory-meta">
            <div>
              <dt>Status</dt>
              <dd>
                <span className={`web-list-pill is-${pill.tone}`}>
                  {pill.tone === "approved" && SHIELD_FILLED}
                  {pill.text}
                </span>
              </dd>
            </div>
            <div>
              <dt>Requested by</dt>
              <dd>{r.submittedVia === "trigger" ? "a schedule" : names(r.submittedBy)}</dd>
            </div>
            {inputs.length > 0 && (
              <div>
                <dt>Inputs</dt>
                <dd>{inputs.join(", ")}</dd>
              </div>
            )}
            <div>
              <dt>Publishes to</dt>
              <dd>{outputLabel}</dd>
            </div>
            {r.recipeVersion !== null && (
              <div>
                <dt>Recipe</dt>
                <dd>v{r.recipeVersion}</dd>
              </div>
            )}
          </dl>
          <ol className="web-factory-trail" aria-label="What happened">
            {steps.map((s) => (
              <li key={s.key} className={`is-${s.state}`}>
                <span className="web-factory-dot" aria-hidden="true">
                  {s.state === "done" ? ICON.check : s.number ?? ""}
                </span>
                <span>
                  <strong>{s.label}</strong>
                  {s.detail && ` ${s.detail}`}
                </span>
              </li>
            ))}
          </ol>
          <div className="web-factory-cols">
            <div className="web-factory-body">
              {trace.receipt && (
                <div className="web-factory-banner">
                  <span>
                    {trace.receipt.status === "published" ? "Published" : "Publishing"} to {outputLabel}
                    {trace.receipt.publishedAt ? ` at ${clock(trace.receipt.publishedAt)}` : ""}.
                  </span>
                  {trace.receipt.status === "published" && notes.some((n) => n.docId === trace.receipt!.noteId) && (
                    <button type="button" className="web-btn" onClick={() => onOpenNote(trace.receipt!.noteId)}>
                      Open the note
                    </button>
                  )}
                </div>
              )}
              {trace.review?.decision === "reject" && trace.review.reason && (
                <div className="web-factory-banner is-rejected">Rejected: {trace.review.reason}</div>
              )}
              {trace.draft?.restricted ? (
                <p className="web-factory-quiet">You can't open every source behind this draft, so its text is hidden from you.</p>
              ) : trace.draft?.content != null ? (
                <ReadingDoc
                  content={draftBody(trace.draft.content, title)}
                  notes={notes}
                  onOpenNote={onOpenNote}
                />
              ) : r.status === "failed" ? (
                <p className="web-factory-quiet">This request stopped: {r.lastError ?? "no attempts left"}. Retry it from the list.</p>
              ) : r.status === "cancelled" ? (
                <p className="web-factory-quiet">This request was cancelled.</p>
              ) : (
                <p className="web-factory-quiet">The automation is still working on this draft. It shows here when it's ready.</p>
              )}
            </div>
            <aside className="web-factory-sources" aria-label="Sources">
              <div className="web-factory-sources-head">
                <span>Sources</span>
                <span>read as {names(factory.ownerUserId)}</span>
              </div>
              {trace.sources.length === 0 ? (
                <p className="web-factory-quiet">No sources read yet.</p>
              ) : (
                <ol>
                  {trace.sources.map((s, i) => {
                    const line = sourceLine(s);
                    const open = !s.restricted && notes.some((n) => n.docId === s.docId);
                    return (
                      <li key={`${s.docId}:${i}`}>
                        <span className="web-factory-n">{i + 1}</span>
                        <span>
                          {open ? (
                            <button type="button" className="web-factory-src" onClick={() => onOpenNote(s.docId)}>
                              {sourceTitle(s)}
                            </button>
                          ) : (
                            <span className="web-factory-src is-static">{sourceTitle(s)}</span>
                          )}
                          <span className={`web-factory-src-line is-${line.tone}`}>{line.text}</span>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
              {skipped && <p className="web-factory-quiet">{skipped}</p>}
            </aside>
          </div>
        </div>
      </div>
      {deciding && (
        <div className="web-factory-footer">
          <input
            className="web-factory-reason"
            value={reason}
            maxLength={4000}
            placeholder="Reason, if you reject (what should change?)"
            aria-label="Reason, if you reject"
            onChange={(e) => setReason(e.target.value)}
          />
          <label className="web-factory-case">
            <input type="checkbox" checked={saveCase} onChange={(e) => setSaveCase(e.target.checked)} />
            <span>Save as eval case</span>
          </label>
          {error && (
            <span className="web-factory-error" role="alert">
              {error}
            </span>
          )}
          <span className="web-factory-footer-gap" />
          <button type="button" className="web-btn" disabled={busy !== null} onClick={() => void decide("reject")}>
            {ICON.close}
            <span>{busy === "reject" ? "Rejecting…" : "Reject"}</span>
          </button>
          <button type="button" className="web-btn primary-dark" disabled={busy !== null} onClick={() => void decide("approve")}>
            {ICON.check}
            <span>{busy === "approve" ? "Publishing…" : `Approve & publish to ${outputLabel}`}</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The draft, drawn by the editor's own reading mode (the same sanitising
 * renderer notes use) in a throwaway read-only view: never bound to a doc,
 * so nothing typed or clicked here can become an edit.
 */
function ReadingDoc({ content, notes, onOpenNote }: { content: string; notes: readonly WebTreeNote[]; onOpenNote: (docId: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const ctx = useRef({ notes, onOpenNote });
  ctx.current = { notes, onOpenNote };
  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      state: createEditorState({
        doc: content,
        collab: false,
        getTitles: () => noteTitles(ctx.current.notes),
        onNavigate: (target: string) => {
          const hit = resolveWikilink(ctx.current.notes, target);
          if (hit) ctx.current.onOpenNote(hit.docId);
        },
        // A draft has no attachments of its own; nothing external is fetched.
        resolveAsset: () => "",
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host.current,
    });
    return () => view.destroy();
  }, [content]);
  return <div className="web-factory-reading" ref={host} />;
}

/** The server refused this person (signed out, no access, or not visible to them). */
function accessRefused(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404);
}
