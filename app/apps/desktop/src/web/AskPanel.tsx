// The web Ask panel (picked option A): a rail panel that answers about the
// page you are on and the vault around it, through the server's Ask
// (`POST /api/orgs/:orgId/ask`). The server never writes: suggested changes
// come back as exact edits, shown here as a numbered diff, and only an Apply
// here writes them, as one editor transaction against the text they were
// planned for. Every decision is in the pure `./askModel`; the conversation,
// the status and the drawing of a turn are shared with the floating "Ask about
// this page" card (`./AskShared`), so "Open in panel" continues its thread.

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject } from "react";
import { ASK_MAX_QUESTION_CHARS, statusMessage } from "./askModel";
import { AskTurnView, applyAskTurn, useFollowWriting, type AskStatusLoad, type AskThreadsApi } from "./AskShared";
import { answererName } from "./askStreamModel";
import { useHelperPrefs } from "./HelperPrefs";
import { threadBusy, threadKey } from "./askThreads";
import { askFootText } from "./localAskModel";
import { resolveWikilink } from "./links";
import type { LiveEditHandle } from "./LiveNote";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

export function AskPanel({
  orgId,
  vaultId,
  vaultName,
  docId,
  notes,
  editHandle,
  onOpenNote,
  status,
  asks,
}: {
  orgId: string;
  vaultId: string;
  vaultName: string;
  /** The open note, which the ask is "on"; null asks about the vault. */
  docId: string | null;
  notes: readonly WebTreeNote[];
  editHandle: MutableRefObject<LiveEditHandle | null>;
  onOpenNote: (docId: string) => void;
  /** `GET …/ask/status`, read once per org for every Ask surface. */
  status: AskStatusLoad | null;
  /** The shared conversations (one per page): the card's thread continues here. */
  asks: AskThreadsApi;
}) {
  const st = status && status.orgId === orgId ? status : null;
  const blocked = st?.value ? statusMessage(st.value) : null;

  const key = threadKey(vaultId, docId);
  const turns = asks.threads[key] ?? [];
  const [question, setQuestion] = useState("");
  const asking = threadBusy(turns);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [turns.length, turns[turns.length - 1]?.state]);
  const logRef = useRef<HTMLDivElement>(null);
  const last = turns[turns.length - 1];
  useFollowWriting(logRef, last?.id ?? null, last?.stream?.text ?? "");
  const helper = useHelperPrefs();
  const nameOf = (t: (typeof turns)[number]) => answererName(t, { name: helper.saved.name, status: helper.status });

  const send = (e?: FormEvent) => {
    e?.preventDefault();
    if (!question.trim() || asking || blocked || !st?.value) return;
    if (asks.send(key, { orgId, vaultId, docId, question })) setQuestion("");
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const openTarget = (target: string) => {
    const hit = resolveWikilink(notes, target);
    if (hit) onOpenNote(hit.docId);
  };

  // Apply is offered only while the open note's editor can take it (a view-only note never shows it).
  const handle = editHandle.current;
  const editable = !!docId && !!handle && handle.docId === docId && handle.editable();

  return (
    <div className="web-ask">
      <div className="web-ask-log" aria-live="polite" ref={logRef}>
        {st === null && <p className="muted web-ask-note">Loading…</p>}
        {st?.failed && <p className="web-ask-note">Couldn't check whether Ask is set up. Reload to try again.</p>}
        {blocked && <p className="web-ask-note" data-ask-blocked="">{blocked}</p>}
        {!blocked && st?.value && turns.length === 0 && (
          <p className="muted web-ask-note">
            {docId
              ? "Ask about this page, or ask for an edit. Answers come from approved pages first."
              : "Ask about anything in this workspace. Answers come from approved pages first."}
          </p>
        )}
        {turns.map((t) => (
          <AskTurnView
            key={t.id}
            turn={t}
            docId={docId}
            onOpenLink={openTarget}
            onOpenNote={onOpenNote}
            canApply={editable}
            onApply={() => void applyAskTurn(editHandle, t, nameOf(t)).then((p) => asks.patch(key, t.id, p))}
            onReject={() => asks.patch(key, t.id, { changes: "rejected", error: undefined })}
            onStop={() => asks.stop(key, t.id)}
          />
        ))}
        <div ref={endRef} />
      </div>
      <form className="web-ask-compose" onSubmit={send}>
        <textarea
          className="web-ask-input"
          aria-label={docId ? "Ask about this page" : "Ask about this workspace"}
          placeholder={docId ? "Ask about this page or ask for an edit…" : "Ask about this workspace…"}
          value={question}
          maxLength={ASK_MAX_QUESTION_CHARS}
          rows={2}
          disabled={!!blocked || !st?.value}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={onKey}
        />
        <button
          type="submit"
          className="web-ask-send"
          aria-label="Send"
          title="Send (Enter)"
          disabled={!question.trim() || asking || !!blocked || !st?.value}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 19V5M6 11l6-6 6 6" />
          </svg>
        </button>
      </form>
      {st?.value?.configured && st.value.model && (
        <p className="web-ask-foot muted">
          {ICON.lock}
          {askFootText(st.value, vaultName)}
        </p>
      )}
    </div>
  );
}
