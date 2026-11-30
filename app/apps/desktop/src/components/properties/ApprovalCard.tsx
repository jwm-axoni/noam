import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  APPROVE_BLOCKED_HINT,
  APPROVE_LABEL,
  APPROVED_PREVIEW_ID,
  HIDE_APPROVED_LABEL,
  VIEW_APPROVED_LABEL,
  approvalCardModel,
  approveFailureMessage,
  approvedPreviewLabel,
  type ApprovalCardModel,
  type NoteApprovalStatus,
} from "../../lib/approval/approvalCard";
import { ApiError } from "../../lib/api";
import { authManager } from "../../lib/auth/authManager";
import { sha256Hex } from "../../lib/bridge/adapter";
import { useStore } from "../../store";
import "../../styles/properties.css";

/** The two server calls the card makes; injectable so tests need no network. */
export interface ApprovalApi {
  getNoteApproval(docId: string, opts?: { content?: boolean }): Promise<NoteApprovalStatus>;
  approveNote(docId: string, expectedRevision: string): Promise<unknown>;
}

/** The card itself: paints one model, owns no state. */
export function ApprovalCardView({
  model,
  busy = false,
  viewing = false,
  approveBlocked = false,
  error = null,
  onApprove,
  onToggleView,
}: {
  model: ApprovalCardModel;
  busy?: boolean;
  viewing?: boolean;
  /** The editor shows a read-only overlay, so the live text is not what is on screen. */
  approveBlocked?: boolean;
  error?: string | null;
  onApprove?: () => void;
  onToggleView?: () => void;
}) {
  return (
    <div className={`approval-card is-${model.tone}`}>
      <span className="approval-chip">
        {model.tone === "approved" ? (
          <svg className="approval-chip-shield" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 2.5l7.5 3.2v6c0 4.8-3.2 8.2-7.5 9.8-4.3-1.6-7.5-5-7.5-9.8v-6z" fill="currentColor" />
            <path d="M8.6 12.1l2.3 2.3 4.6-4.7" fill="none" stroke="var(--verified-soft)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <span className="approval-chip-dot" aria-hidden="true" />
        )}
        {model.chip}
      </span>
      <p className="approval-meta">
        {model.meta.map((part, i) =>
          part.mono ? <code key={i}>{part.text}</code> : <span key={i}>{part.text}</span>,
        )}
      </p>
      {error && (
        <p className="approval-error" role="alert">{error}</p>
      )}
      {(model.showApprove || model.showViewApproved) && (
        <div className="approval-actions">
          {model.showApprove && (
            <button
              type="button"
              className="primary sm"
              disabled={busy || approveBlocked}
              title={approveBlocked ? APPROVE_BLOCKED_HINT : undefined}
              onClick={onApprove}
            >
              {APPROVE_LABEL}
            </button>
          )}
          {model.showViewApproved && (
            <button
              type="button"
              className="secondary approval-view"
              aria-pressed={viewing}
              disabled={busy}
              onClick={onToggleView}
            >
              {viewing ? HIDE_APPROVED_LABEL : VIEW_APPROVED_LABEL}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Loads the open note's approval status and wires the two actions. Renders
 * nothing until the server has answered, and nothing if it refuses (no read
 * access, or a note the server does not hold).
 *
 * `getText` returns the exact markdown in the editor right now; its sha256 is
 * the `expectedRevision` an approve sends, so the decision binds to the text on
 * screen and a concurrent edit turns into a 409 instead of a silent approval.
 */
export function ApprovalCard({
  docId,
  getText,
  textRevision,
  api = authManager.api,
  wrap,
}: {
  docId: string;
  getText: () => string;
  /** Changes whenever the editor's text may have changed. */
  textRevision: number;
  api?: ApprovalApi;
  /** Wraps the card (the panel's section chrome), so nothing renders without one. */
  wrap?: (card: ReactNode) => ReactNode;
}) {
  const [status, setStatus] = useState<NoteApprovalStatus | null>(null);
  const [editorRevision, setEditorRevision] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const viewing = useStore((s) => s.versionPreview?.versionId === APPROVED_PREVIEW_ID);
  // Any read-only overlay (the approved text, or a History version) covers the
  // live editor. Approving then would bind the decision to text the reviewer
  // is not looking at, so the action is off until the overlay is gone.
  const previewing = useStore((s) => s.versionPreview != null);
  const docRef = useRef(docId);
  docRef.current = docId;
  const getTextRef = useRef(getText);
  getTextRef.current = getText;
  // "View approved" request token: bumped by every click, by a note switch and
  // by unmount. A response whose token is no longer current belongs to a card
  // or a note that is gone, and must not paint the overlay (a late answer used
  // to write a stale `versionPreview` over whatever the editor showed next).
  const viewRequest = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const next = await api.getNoteApproval(docId);
      if (docRef.current === docId) setStatus(next);
    } catch (e) {
      console.warn("[approval] status failed", e);
      if (docRef.current === docId) setStatus(null);
    }
  }, [api, docId]);

  const hidePreview = useCallback(() => {
    if (useStore.getState().versionPreview?.versionId === APPROVED_PREVIEW_ID) {
      useStore.getState().clearVersionPreview();
    }
  }, []);

  useEffect(() => {
    setStatus(null);
    setError(null);
    void refresh();
    // Leaving the note (or closing the panel) must drop the read-only overlay,
    // and any "View approved" still in flight for it.
    return () => {
      viewRequest.current++;
      hidePreview();
    };
  }, [refresh, hidePreview]);

  // Hash of the editor's text, settled for a beat so typing does not re-hash
  // on every keystroke. The approve action hashes again at click time.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void sha256Hex(getTextRef.current()).then((hash) => {
        if (!cancelled) setEditorRevision(hash);
      });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [docId, textRevision]);

  if (!status) return null;

  const approve = async () => {
    if (useStore.getState().versionPreview != null) return;
    setBusy(true);
    setError(null);
    try {
      const expectedRevision = await sha256Hex(getTextRef.current());
      setEditorRevision(expectedRevision);
      await api.approveNote(docId, expectedRevision);
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as { code?: string } | undefined) : undefined;
      setError(
        approveFailureMessage({
          status: e instanceof ApiError ? e.status : undefined,
          code: body?.code ?? null,
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    }
    await refresh();
    if (docRef.current === docId) setBusy(false);
  };

  const toggleView = async () => {
    if (viewing) {
      hidePreview();
      return;
    }
    setError(null);
    const token = ++viewRequest.current;
    try {
      const full = await api.getNoteApproval(docId, { content: true });
      if (viewRequest.current !== token || docRef.current !== docId) return;
      setStatus(full);
      if (full.content == null || full.approvedRevision == null) return;
      useStore.setState({
        versionPreview: {
          versionId: APPROVED_PREVIEW_ID,
          content: full.content,
          label: approvedPreviewLabel(full.approvedRevision),
        },
      });
    } catch (e) {
      if (viewRequest.current !== token) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const card = (
    <ApprovalCardView
      model={approvalCardModel(status, editorRevision)}
      busy={busy}
      viewing={viewing}
      approveBlocked={previewing}
      error={error}
      onApprove={() => void approve()}
      onToggleView={() => void toggleView()}
    />
  );
  return <>{wrap ? wrap(card) : card}</>;
}
