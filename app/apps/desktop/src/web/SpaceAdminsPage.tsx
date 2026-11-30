// Space settings › Admins (the shared Admins tab of the picked option A, parity list in
// `docs/design/space-admins/`): who runs a team's space. The team's lead (from the
// directory, or an admin's fix in Settings › Groups) and its stewards are admins
// from day one and can't be removed here; anyone who runs the space can add more
// and remove the ones added (`GET/POST/DELETE /api/orgs/:orgId/spaces/:groupId/admins`).
// Running a space is never a grant: who reads a page is still decided by sharing.
// Every decision is in `spaceAdminsModel.ts`.

import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { SpaceAdminsView } from "../lib/spaceAdminsTypes";
import { SpaceSettingsTabs } from "./SpaceVerifiedPage";
import { addOptions, adminErrorText, adminLoadErrorText, adminRows, initials, workspaceAdminsText } from "./spaceAdminsModel";

type Load = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; view: SpaceAdminsView };

export function SpaceAdminsPage({
  api,
  orgId,
  groupId,
  onKnowledgeBase,
  onVerified,
}: {
  api: ApiClient;
  orgId: string;
  groupId: string;
  /** Opens the Knowledge base tab, when the space has a knowledge base the person manages. */
  onKnowledgeBase: (() => void) | null;
  /** Opens the Verified pages tab. */
  onVerified: (() => void) | null;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [state, setState] = useState<{ kind: "idle" } | { kind: "saving" } | { kind: "error"; text: string }>({ kind: "idle" });
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    setState({ kind: "idle" });
    api.getSpaceAdmins(orgId, groupId, { directory: true }).then(
      (view) => !cancelled && setLoad({ status: "ready", view }),
      (e) => !cancelled && setLoad({ status: "error", text: adminLoadErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, groupId]);
  if (load.status !== "ready") {
    return (
      <div className="web-features web-review-quiet" role="status">
        {load.status === "loading" ? "Loading…" : load.text}
      </div>
    );
  }
  const view = load.view;
  const name = view.groupName;
  const rows = adminRows(view);
  // A write answers the new list without the directory: keep the one already loaded.
  const apply = (next: SpaceAdminsView) => setLoad({ status: "ready", view: { ...next, directory: next.directory ?? view.directory } });
  const add = async (userId: string) => {
    setState({ kind: "saving" });
    try {
      apply(await api.addSpaceAdmin(orgId, groupId, userId));
      setState({ kind: "idle" });
    } catch (e) {
      setState({ kind: "error", text: adminErrorText(e) });
    }
  };
  const remove = async (userId: string) => {
    setState({ kind: "saving" });
    try {
      apply(await api.removeSpaceAdmin(orgId, groupId, userId));
      setConfirm(null);
      setState({ kind: "idle" });
    } catch (e) {
      setState({ kind: "error", text: adminErrorText(e) });
    }
  };
  const busy = state.kind === "saving";
  return (
    <div className="web-features web-kbs">
      <div className="web-features-main">
        <div className="web-kbs-col">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>{name}</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Space settings</span>
          </nav>
          <h1>{name} settings</h1>
          <SpaceSettingsTabs active="admins" onKnowledgeBase={onKnowledgeBase} onVerified={onVerified} onAdmins={null} />
          <section className="web-kbs-section" aria-labelledby="sad-title">
            <h2 id="sad-title">Space admins</h2>
            <p className="web-kbs-desc">
              Space admins change this space's settings and its knowledge base, and choose who reviews pages. Workspace admins
              can always do this too.
            </p>
            <table className="web-sad-table">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Why they're an admin</th>
                  <th scope="col">
                    <span className="web-sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.userId}>
                    <th scope="row">
                      <span className="web-sad-person">
                        <span className="web-sad-avatar" aria-hidden="true">
                          {r.initials}
                        </span>
                        <span className="web-sad-name">
                          <span>{r.name}</span>
                          {r.email && <span className="web-sad-sub">{r.email}</span>}
                        </span>
                      </span>
                    </th>
                    <td className="web-sad-why">
                      {r.tag && <span className="web-sad-tag">{r.tag}</span>}
                      <span>{r.why}</span>
                    </td>
                    <td className="web-sad-act">
                      {!r.removable ? (
                        <span className="web-sad-quiet">Can't be removed here</span>
                      ) : confirm === r.userId ? (
                        <span className="web-sad-confirm" role="group" aria-label={`Remove ${r.name}?`}>
                          <span>Remove {r.name}?</span>
                          <button type="button" className="web-kbs-link is-quiet" onClick={() => setConfirm(null)} disabled={busy}>
                            Keep
                          </button>
                          <button type="button" className="web-kbs-link is-danger" onClick={() => void remove(r.userId)} disabled={busy}>
                            Remove
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="web-kbs-link"
                          aria-label={`Remove ${r.name}`}
                          onClick={() => setConfirm(r.userId)}
                          disabled={busy}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={3} className="web-sad-quiet">
                      Nobody runs this space yet besides the workspace admins.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <AddAdmin view={view} busy={busy} onAdd={(id) => void add(id)} />
            {state.kind === "error" && (
              <p className="web-me-status is-error" role="alert">
                {state.text}
              </p>
            )}
            <div className="web-sad-workspace">
              <h3>Workspace admins</h3>
              <p>{workspaceAdminsText(view)}</p>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function AddAdmin({ view, busy, onAdd }: { view: SpaceAdminsView; busy: boolean; onAdd: (userId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const close = () => {
    setOpen(false);
    setQuery("");
    btn.current?.focus();
  };
  const options = open ? addOptions(view, query) : [];
  return (
    <div className="web-sad-add" ref={wrap}>
      <button
        ref={btn}
        type="button"
        className="web-kbs-link"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={busy}
        onClick={() => (open ? close() : setOpen(true))}
      >
        + Add an admin
      </button>
      {open && (
        <div
          className="web-kbs-pop web-sad-pop"
          role="dialog"
          aria-label="Add an admin"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            }
          }}
        >
          <input
            autoFocus
            type="search"
            placeholder="Search people"
            aria-label="Search people"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ul role="listbox" aria-label="People">
            {options.length === 0 && <li className="web-kbs-pop-empty">Nobody else matches.</li>}
            {options.slice(0, 50).map((p) => (
              <li key={p.userId} role="option" aria-selected="false">
                <button
                  type="button"
                  onClick={() => {
                    onAdd(p.userId);
                    close();
                  }}
                >
                  <span className="web-sad-opt">
                    <span className="web-sad-avatar is-small" aria-hidden="true">
                      {initials(p.name)}
                    </span>
                    <span>{p.name}</span>
                  </span>
                  <span className="web-kbs-pop-sub">{p.email}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
