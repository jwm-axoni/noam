// Space settings › Verified pages (picked option A, mockups + parity list in
// `docs/design/rename-review/`): one row, "When someone renames a verified
// page", saved the moment a choice is picked (`PUT /api/vaults/:vaultId/rename-review`).
// Workspace owners and admins, and for a team's space its space admins, may change it;
// everyone else sees it read-only. Every decision is in `renameReviewModel.ts`.

import { useEffect, useId, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { RenameReviewView } from "../lib/verificationTypes";
import {
  RENAME_CHOICES,
  changedText,
  choiceOf,
  inheritedText,
  renameReviewLoadError,
  renameReviewSaveError,
  savedText,
  type RenameChoice,
} from "./renameReviewModel";

/**
 * The tab strip every Space settings tab draws: Knowledge base only when the space has one the person
 * manages, Admins only for a team's space (the company's is run by workspace owners and admins).
 */
export function SpaceSettingsTabs({
  active,
  onKnowledgeBase,
  onVerified,
  onAdmins = null,
}: {
  active: "kb" | "verified" | "admins";
  onKnowledgeBase: (() => void) | null;
  onVerified: (() => void) | null;
  onAdmins?: (() => void) | null;
}) {
  const tab = (key: "kb" | "verified" | "admins", label: string, go: (() => void) | null) => (
    <button
      type="button"
      role="tab"
      aria-selected={active === key}
      className={active === key ? "is-active" : undefined}
      onClick={() => active !== key && go?.()}
    >
      {label}
    </button>
  );
  return (
    <div className="web-kbs-tabs" role="tablist" aria-label="Space settings">
      {onKnowledgeBase || active === "kb" ? tab("kb", "Knowledge base", onKnowledgeBase) : null}
      {onVerified || active === "verified" ? tab("verified", "Verified pages", onVerified) : null}
      {onAdmins || active === "admins" ? tab("admins", "Admins", onAdmins) : null}
    </div>
  );
}

type Load = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; view: RenameReviewView };

export function SpaceVerifiedPage({
  api,
  vaultId,
  groupId,
  onKnowledgeBase,
  onAdmins = null,
}: {
  api: ApiClient;
  vaultId: string;
  /** The team whose space it is; null for the company space. */
  groupId: string | null;
  /** Opens the Knowledge base tab, when the space has a knowledge base the person manages. */
  onKnowledgeBase: (() => void) | null;
  /** Opens the Admins tab, for a team's space whose settings the person may change. */
  onAdmins?: (() => void) | null;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; text: string }
  >({
    kind: "idle",
  });
  const rowId = useId();
  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    setState({ kind: "idle" });
    api.getRenameReview(vaultId, groupId).then(
      (view) => !cancelled && setLoad({ status: "ready", view }),
      (e) => !cancelled && setLoad({ status: "error", text: renameReviewLoadError(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, groupId]);
  if (load.status !== "ready") {
    return (
      <div className="web-features web-review-quiet" role="status">
        {load.status === "loading" ? "Loading…" : load.text}
      </div>
    );
  }
  const view = load.view;
  const name = view.space.name;
  const pick = async (choice: RenameChoice) => {
    if (choice === choiceOf(view) || state.kind === "saving") return;
    setState({ kind: "saving" });
    try {
      const next = await api.putRenameReview(vaultId, groupId, choice === "review");
      setLoad({ status: "ready", view: next });
      setState({ kind: "saved" });
    } catch (e) {
      setState({ kind: "error", text: renameReviewSaveError(e) });
    }
  };
  const changed = changedText(view) ?? inheritedText(view);
  const status =
    state.kind === "saving"
      ? "Saving…"
      : state.kind === "saved"
        ? savedText(view)
        : state.kind === "error"
          ? state.text
          : !view.canManage
            ? view.space.kind === "team"
              ? "Only workspace owners and admins, or this space's admins, can change this."
              : "Only workspace owners and admins can change this."
            : (changed ?? "");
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
          <SpaceSettingsTabs
            active="verified"
            onKnowledgeBase={onKnowledgeBase}
            onVerified={null}
            onAdmins={view.space.kind === "team" && view.canManage ? onAdmins : null}
          />
          <section className="web-kbs-section" aria-labelledby="svp-title">
            <h2 id="svp-title">Verified pages</h2>
            <p className="web-kbs-desc">
              Pages in this space that a reviewer has verified. Editing one sends it back to review.
            </p>
            <div className="web-kbs-row">
              <div className="web-kbs-row-text">
                <h3 id={rowId}>When someone renames a verified page</h3>
                <p>A new name breaks links to the page, so by default a reviewer checks it.</p>
              </div>
              <div className="web-kbs-row-control">
                <select
                  aria-labelledby={rowId}
                  value={choiceOf(view)}
                  disabled={!view.canManage || state.kind === "saving"}
                  onChange={(e) => void pick(e.target.value as RenameChoice)}
                >
                  {RENAME_CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <p
              className={`web-me-status web-svp-status${state.kind === "saved" ? " is-ok" : ""}${state.kind === "error" ? " is-error" : ""}`}
              role="status"
            >
              {state.kind === "saved" && <span aria-hidden="true">✓ </span>}
              {status}
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
