// The Ask dock panel: a conversation with an AI about the open note and the
// notes around it. Who answers is the person's pick: a local agent found on
// this computer (Claude Code, Codex, Pi, on their own subscription login) or
// Claude through their own API key. Answers render as cards; in "Suggest edits" mode the model
// can also propose changes, which appear as pending suggestions in the note
// and in the Review panel. Nothing in this panel writes the note directly:
// even "Insert at cursor" creates a suggestion the person then accepts.
//
// Model text is untrusted. It is rendered as React text children only, and
// [[wikilinks]] become buttons that resolve through the index before opening.

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { PanelBodyProps } from "../../layout/panelRegistry";
import { askKey, createAnthropicBackend, type AskBackend } from "../../lib/ask/backend";
import { loadChoice, resolveChoice, saveChoice, type AskBackendChoice } from "../../lib/ask/choice";
import { createLocalAgentBackend, LOCAL_AGENT_NAMES } from "../../lib/ask/localAgents";
import { applyAction, describeAction, type AskAction } from "../../lib/ask/actions";
import { createActionHost } from "../../lib/ask/actionHost";
import { createVaultToolHost, gatherAskContext, liveEditorNote, watchVaultForAsk } from "../../lib/ask/context";
import { splitWikilinks, type AskMode } from "../../lib/ask/prompt";
import { caretProposal, type AskProposal } from "../../lib/ask/proposals";
import { openReviewPanel } from "../../lib/ask/open";
import { ask, stopAsking, type AskDeps } from "../../lib/ask/session";
import { useAskStore, type AskTurn } from "../../lib/ask/store";
import { copyText } from "../../lib/clipboard";
import * as ipc from "../../lib/ipc";
import { noteLabel } from "../../lib/notePath";
import { onMobileDevice } from "../../lib/shellMode";
import { useStore } from "../../store";
import { DiffText } from "../review/DiffText";
import "./ask.css";

export const STARTERS: readonly { label: string; prompt: string; mode: AskMode }[] = [
  { label: "Tighten this section", prompt: "Tighten the writing in this note. Keep the meaning, cut the filler.", mode: "suggest" },
  { label: "Find related notes", prompt: "Which other notes in the workspace relate to this one, and how?", mode: "ask" },
  { label: "Summarize backlinks", prompt: "Summarize what the notes linking here say about this note.", mode: "ask" },
  { label: "Draft from outline", prompt: "Draft prose under each heading of this outline, as suggestions.", mode: "suggest" },
];

watchVaultForAsk(() => {
  stopAsking();
  useAskStore.getState().resetForVault();
});

// Accepting a vault action writes through the same paths the sidebar uses,
// pinned to the vault open at that moment.
useAskStore.getState().setActionRunner((a) => applyAction(createActionHost(), a));

// The API path can look things up across the vault; the local agents run as
// plain text and only see the context they are handed.
const apiBackend = createAnthropicBackend(undefined, undefined, createVaultToolHost);
const agentBackends = new Map<ipc.LocalAgentId, AskBackend>();

function depsFor(choice: AskBackendChoice): AskDeps {
  let backend = apiBackend;
  if (choice !== "api") {
    backend = agentBackends.get(choice) ?? createLocalAgentBackend(choice);
    agentBackends.set(choice, backend);
  }
  return {
    backend,
    label: choice === "api" ? "Claude" : LOCAL_AGENT_NAMES[choice],
    gatherContext: gatherAskContext,
    liveNote: () => {
      const live = liveEditorNote();
      return live ? { docId: live.docId, text: live.text } : null;
    },
  };
}

/** Agents installed on this computer; null until the first scan answers. */
function useLocalAgents(): { agents: ipc.LocalAgentInfo[] | null; scanning: boolean; rescan: () => void } {
  const [agents, setAgents] = useState<ipc.LocalAgentInfo[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const live = useRef(true);
  const scan = (refresh: boolean) => {
    // iOS gives apps no shell, so there is nothing to find or run.
    if (onMobileDevice()) {
      setAgents([]);
      return;
    }
    setScanning(true);
    // A failed scan (or a build without the command) just means no agents.
    Promise.resolve()
      .then(() => ipc.detectLocalAgents(refresh))
      .catch(() => [] as ipc.LocalAgentInfo[])
      .then((found) => {
        if (!live.current) return;
        setAgents(found ?? []);
        setScanning(false);
      });
  };
  useEffect(() => {
    live.current = true;
    scan(false);
    return () => {
      live.current = false;
    };
  }, []);
  return { agents, scanning, rescan: () => scan(true) };
}

type KeyState = "loading" | "missing" | "set";

function useAskKey(): [KeyState, (v: KeyState) => void] {
  const [state, setState] = useState<KeyState>("loading");
  useEffect(() => {
    let live = true;
    askKey
      .get()
      .then((k) => live && setState(k ? "set" : "missing"))
      .catch(() => live && setState("missing"));
    return () => {
      live = false;
    };
  }, []);
  return [state, setState];
}

export function KeySetup({
  onSaved,
  onCancel,
  title = "Connect Claude",
}: {
  onSaved: () => void;
  onCancel?: () => void;
  title?: string;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await askKey.set(value);
      onSaved();
    } catch {
      setError("Couldn't save the key to the system keychain.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="ask-key" onSubmit={submit}>
      <p className="ask-key-title">{title}</p>
      <p className="ask-muted">
        Ask uses your own Anthropic API key. It is stored in this device's keychain and only ever sent to the
        Anthropic API, never to your Noam server or teammates.
      </p>
      <label className="ask-key-label" htmlFor="ask-key-input">
        API key
      </label>
      <input
        id="ask-key-input"
        className="ask-key-input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder="sk-ant-…"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
      <div className="ask-key-actions">
        {onCancel && (
          <button type="button" className="ask-btn ask-btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="ask-btn ask-btn--primary" disabled={!value.trim() || saving}>
          Save key
        </button>
      </div>
    </form>
  );
}

function AnswerText({ text, onOpenNote }: { text: string; onOpenNote: (path: string) => void }) {
  const pieces = useMemo(() => splitWikilinks(text), [text]);
  const open = async (target: string) => {
    // A link from this vault's answer must never open a same-named note in a
    // vault opened while the lookup was in flight.
    const epoch = useStore.getState().vault?.epoch ?? null;
    const hit = await ipc.resolveWikilink(target).catch(() => null);
    if (hit && (useStore.getState().vault?.epoch ?? null) === epoch) onOpenNote(hit.path);
  };
  return (
    <div className="ask-answer-text">
      {pieces.map((p, i) =>
        p.type === "text" ? (
          <span key={i}>{p.text}</span>
        ) : (
          <button key={i} type="button" className="ask-link" onClick={() => void open(p.target)}>
            {p.label}
          </button>
        ),
      )}
    </div>
  );
}

const STATE_LABEL: Record<AskProposal["state"], string> = {
  pending: "Waiting for review",
  accepted: "Accepted",
  rejected: "Rejected",
  conflict: "Needs a choice",
};

function ProposalRow({ p }: { p: AskProposal }) {
  const accept = useAskStore((s) => s.accept);
  const reject = useAskStore((s) => s.reject);
  const reveal = useAskStore((s) => s.reveal);
  return (
    <li className={`ask-proposal ask-proposal--${p.state}`}>
      <div className="ask-proposal-head">
        <span className="ask-proposal-title">{p.title}</span>
        <span className="ask-badge">{p.staleReason ? "Not applied" : STATE_LABEL[p.state]}</span>
      </div>
      <div className="ask-proposal-diff">
        <DiffText before={p.before} after={p.after} />
      </div>
      {p.staleReason && <p className="ask-muted">{p.staleReason}</p>}
      {p.state === "pending" && (
        <div className="ask-proposal-actions">
          <button type="button" className="ask-btn ask-btn--ghost" onClick={() => reveal(p.id)}>
            Show in note
          </button>
          <button type="button" className="ask-btn" onClick={() => reject(p.id)}>
            Reject
          </button>
          <button type="button" className="ask-btn ask-btn--accept" onClick={() => accept(p.id)}>
            Accept
          </button>
        </div>
      )}
    </li>
  );
}

const PREVIEW_CHARS = 600;

function ActionRow({ a }: { a: AskAction }) {
  const acceptAction = useAskStore((s) => s.acceptAction);
  const rejectAction = useAskStore((s) => s.rejectAction);
  const applying = useAskStore((s) => s.applying.includes(a.id));
  const { verb, target } = describeAction(a);
  const preview =
    a.kind === "edit_note"
      ? { before: a.anchor, after: a.mode === "replace" ? a.replacement : a.anchor + a.replacement }
      : a.kind === "create_note" && a.content.trim()
        ? { before: "", after: a.content.length > PREVIEW_CHARS ? `${a.content.slice(0, PREVIEW_CHARS)}…` : a.content }
        : null;
  return (
    <li className={`ask-proposal ask-proposal--${a.state}`}>
      <div className="ask-proposal-head">
        <span className="ask-proposal-title">{a.title}</span>
        <span className="ask-badge">{applying ? "Applying…" : a.error ? "Not applied" : STATE_LABEL[a.state]}</span>
      </div>
      <p className="ask-action-target">
        <span className="ask-action-verb">{verb}</span> {target}
      </p>
      {preview && (
        <div className="ask-proposal-diff">
          <DiffText before={preview.before} after={preview.after} />
        </div>
      )}
      {a.error && <p className="ask-muted">{a.error}</p>}
      {a.state === "pending" && (
        <div className="ask-proposal-actions">
          <button type="button" className="ask-btn" disabled={applying} onClick={() => rejectAction(a.id)}>
            Reject
          </button>
          <button type="button" className="ask-btn ask-btn--accept" disabled={applying} onClick={() => void acceptAction(a.id)}>
            {a.error ? "Try again" : "Accept"}
          </button>
        </div>
      )}
    </li>
  );
}

function AssistantCard({ turn, onOpenNote, deps }: { turn: AskTurn; onOpenNote: (path: string) => void; deps: AskDeps }) {
  const proposals = useAskStore((s) => s.proposals);
  const busy = useAskStore((s) => s.busy);
  const addProposals = useAskStore((s) => s.addProposals);
  const acceptAll = useAskStore((s) => s.acceptAll);
  const rejectAll = useAskStore((s) => s.rejectAll);
  const mine = useMemo(
    () => (turn.proposalIds ?? []).map((id) => proposals.find((p) => p.id === id)).filter((p): p is AskProposal => !!p),
    [turn.proposalIds, proposals],
  );
  const actions = useAskStore((s) => s.actions);
  const myActions = useMemo(
    () => (turn.actionIds ?? []).map((id) => actions.find((a) => a.id === id)).filter((a): a is AskAction => !!a),
    [turn.actionIds, actions],
  );
  // Suggestions first, then vault actions, each in the order proposed: Accept
  // all runs them in exactly this order.
  const pending = [
    ...mine.filter((p) => p.state === "pending").map((p) => p.id),
    ...myActions.filter((a) => a.state === "pending").map((a) => a.id),
  ];
  const changes = mine.length + myActions.length;
  const [copied, setCopied] = useState(false);
  const lookups = turn.lookups?.length ?? 0;
  const meta = [
    changes ? `${changes} change${changes === 1 ? "" : "s"}` : null,
    lookups ? `${lookups} lookup${lookups === 1 ? "" : "s"}` : !changes && turn.readCount ? `read ${turn.readCount} note${turn.readCount === 1 ? "" : "s"}` : null,
  ].filter(Boolean).join(" · ");
  const done = turn.status === "done";
  const insertAtCursor = () => {
    const live = liveEditorNote();
    if (!live) {
      useAskStore.setState({ notice: "Open a note to insert into it." });
      return;
    }
    const p = caretProposal(live.docId, live.text, live.caret, turn.text);
    if (!p) {
      useAskStore.setState({ notice: "Couldn't pin that cursor position. Move the cursor next to some distinctive text and try again." });
      return;
    }
    addProposals([p]);
  };
  return (
    <article className={`ask-card${turn.status === "error" ? " ask-card--error" : ""}`} aria-busy={turn.status === "streaming"}>
      <header className="ask-card-head">
        <span className="ask-muted">
          <span title={turn.lookups?.join("\n") || undefined}>{turn.via ?? "Claude"}{meta ? ` · ${meta}` : ""}</span>
          {turn.status === "streaming" && " · thinking…"}
        </span>
        {done && turn.text && (
          <span className="ask-card-tools">
            <button type="button" className="ask-icon" aria-label="Insert at cursor as a suggestion" title="Insert at cursor as a suggestion" onClick={insertAtCursor}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5M3 12h11M10 8l4 4-4 4" /></svg>
            </button>
            <button
              type="button"
              className="ask-icon"
              aria-label={copied ? "Copied" : "Copy"}
              title={copied ? "Copied" : "Copy"}
              onClick={() => void copyText(turn.text).then((ok) => ok && setCopied(true))}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></svg>
            </button>
          </span>
        )}
      </header>
      {turn.text ? <AnswerText text={turn.text} onOpenNote={onOpenNote} /> : turn.status === "streaming" ? <div className="ask-dots" aria-hidden="true"><i /><i /><i /></div> : null}
      {pending.length > 1 && (
        <div className="ask-bulk" role="group" aria-label="All changes in this answer">
          <span className="ask-muted">{pending.length} waiting</span>
          <span className="ask-composer-spacer" />
          <button type="button" className="ask-btn ask-btn--ghost" onClick={() => rejectAll(pending)}>
            Reject all
          </button>
          <button type="button" className="ask-btn ask-btn--accept" onClick={() => void acceptAll(pending)}>
            Accept all
          </button>
        </div>
      )}
      {changes > 0 && (
        <ul className="ask-proposals" aria-label="Changes">
          {mine.map((p) => (
            <ProposalRow key={p.id} p={p} />
          ))}
          {myActions.map((a) => (
            <ActionRow key={a.id} a={a} />
          ))}
        </ul>
      )}
      {(turn.dropped ?? []).map((line, i) => (
        <p key={i} className="ask-muted">
          {line}
        </p>
      ))}
      {turn.status !== "streaming" && turn.question && (
        <div className="ask-card-foot">
          <button
            type="button"
            className="ask-icon"
            aria-label="Retry"
            title="Retry"
            disabled={busy}
            onClick={() => void ask(turn.question!, turn.mode ?? "ask", deps)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" /></svg>
          </button>
        </div>
      )}
    </article>
  );
}

/**
 * Shown when nothing can answer yet, or when the person picks "Connect…":
 * the agents found on this computer first, an API key as the fallback.
 */
export function ConnectScreen({
  agents,
  scanning,
  onRescan,
  onPick,
  onKeySaved,
  onCancel,
}: {
  agents: ipc.LocalAgentInfo[];
  scanning: boolean;
  onRescan: () => void;
  onPick: (id: ipc.LocalAgentId) => void;
  onKeySaved: () => void;
  onCancel?: () => void;
}) {
  // No local agents on a phone: the API key is the only way in.
  if (onMobileDevice()) {
    return (
      <div className="ask-connect">
        <KeySetup onSaved={onKeySaved} onCancel={onCancel} title="Use an Anthropic API key" />
      </div>
    );
  }
  return (
    <div className="ask-connect">
      <section className="ask-agents" aria-label="Agents on this computer">
        <p className="ask-key-title">Use an agent on this computer</p>
        <p className="ask-muted">
          Noam runs Claude Code, Codex or Pi with the login you already have, so answers come from your own
          subscription. They get the note as text and no tools: edits come back as suggestions you review.
        </p>
        {agents.length > 0 ? (
          <ul className="ask-agent-list">
            {agents.map((a) => (
              <li key={a.id}>
                <button type="button" className="ask-agent" onClick={() => onPick(a.id)} title={a.path}>
                  <span className="ask-agent-name">{a.name}</span>
                  {a.version && <span className="ask-muted">{a.version}</span>}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ask-muted">
            {scanning
              ? "Looking for Claude Code, Codex and Pi…"
              : "None found. Install Claude Code, Codex or Pi, sign in once in a terminal, then scan again."}
          </p>
        )}
        <button type="button" className="ask-link-quiet" onClick={onRescan} disabled={scanning}>
          {scanning ? "Scanning…" : "Scan again"}
        </button>
      </section>
      <div className="ask-or" role="separator">
        <span>or</span>
      </div>
      <KeySetup onSaved={onKeySaved} onCancel={onCancel} title="Use an Anthropic API key" />
    </div>
  );
}

const CONNECT = "__connect";

export function AskPanel({ activeNotePath, onOpenNote, visible }: PanelBodyProps) {
  const [keyState, setKeyState] = useAskKey();
  const [changingKey, setChangingKey] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const { agents, scanning, rescan } = useLocalAgents();
  const [saved, setSaved] = useState<AskBackendChoice | null>(loadChoice);
  const choice = agents ? resolveChoice(saved, agents, keyState === "set") : null;
  const deps = useMemo(() => (choice ? depsFor(choice) : null), [choice]);
  const pick = (c: AskBackendChoice) => {
    saveChoice(c);
    setSaved(c);
    setConnecting(false);
  };
  const turns = useAskStore((s) => s.turns);
  const mode = useAskStore((s) => s.mode);
  const setMode = useAskStore((s) => s.setMode);
  const busy = useAskStore((s) => s.busy);
  const draft = useAskStore((s) => s.draft);
  const focusTick = useAskStore((s) => s.focusTick);
  const setDraft = useAskStore((s) => s.setDraft);
  const notice = useAskStore((s) => s.notice);
  const clearNotice = useAskStore((s) => s.clearNotice);
  const reset = useAskStore((s) => s.reset);
  const autoApply = useAskStore((s) => s.autoApply);
  const setAutoApply = useAskStore((s) => s.setAutoApply);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);

  // Follow the conversation as it streams.
  const lastText = turns[turns.length - 1]?.text;
  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, lastText]);

  // The selection toolbar's Ask button (and the home screen, and ⌘J) want the
  // cursor here. A request made while the composer is not mounted yet (the
  // keychain read still loading, or the key setup showing) stays pending until
  // it is, instead of being dropped.
  const focusHandled = useRef(0);
  useEffect(() => {
    if (!visible || !focusTick || focusTick === focusHandled.current) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    focusHandled.current = focusTick;
  }, [visible, focusTick, keyState, changingKey]);

  const send = (text = draft, m: AskMode = mode) => {
    if (!text.trim() || busy || !deps) return;
    setDraft("");
    clearNotice();
    void ask(text, m, deps);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  if (keyState === "loading" || agents === null) return <div className="ask-panel" />;
  if (changingKey) {
    return (
      <div className="ask-panel">
        <KeySetup
          onSaved={() => {
            setChangingKey(false);
            setKeyState("set");
          }}
          onCancel={() => setChangingKey(false)}
        />
      </div>
    );
  }
  if (!choice || !deps || connecting) {
    return (
      <div className="ask-panel">
        <ConnectScreen
          agents={agents}
          scanning={scanning}
          onRescan={rescan}
          onPick={pick}
          onKeySaved={() => {
            setKeyState("set");
            pick("api");
          }}
          onCancel={connecting && choice ? () => setConnecting(false) : undefined}
        />
      </div>
    );
  }

  const noteName = activeNotePath && /\.md$/i.test(activeNotePath) ? noteLabel(activeNotePath) : null;

  return (
    <div className="ask-panel">
      <div className="ask-thread" ref={threadRef} aria-live="polite">
        {turns.length === 0 ? (
          <div className="ask-start">
            <p className="ask-muted">{noteName ? "Start from the note you're in" : "Open a note to ask about it, or ask about the workspace"}</p>
            <div className="ask-starters">
              {STARTERS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className="ask-pill"
                  disabled={busy || (s.mode === "suggest" && !noteName)}
                  onClick={() => {
                    setMode(s.mode);
                    send(s.prompt, s.mode);
                  }}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map((t) =>
            t.role === "user" ? (
              <p key={t.id} className="ask-question">
                {t.text}
              </p>
            ) : (
              <AssistantCard key={t.id} turn={t} onOpenNote={onOpenNote} deps={deps} />
            ),
          )
        )}
      </div>

      {notice && (
        <p className="ask-notice" role="status">
          {notice}
          <button type="button" className="ask-icon" aria-label="Dismiss" onClick={clearNotice}>
            ×
          </button>
        </p>
      )}

      <form
        className="ask-composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <div className="ask-context-chip" title={activeNotePath ?? undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" /><path d="M14 3v5h5" /></svg>
          <span>{noteName ? `${noteName} + related notes` : "Workspace search"}</span>
        </div>
        <label className="ask-sr" htmlFor="ask-input">
          Ask about this note or the workspace
        </label>
        <textarea
          id="ask-input"
          ref={inputRef}
          className="ask-input"
          rows={2}
          placeholder="Ask about this note or the workspace…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="ask-composer-row">
          <label className="ask-sr" htmlFor="ask-mode">
            Mode
          </label>
          <select id="ask-mode" className="ask-mode" value={mode} onChange={(e) => setMode(e.target.value as AskMode)}>
            <option value="ask">Ask</option>
            <option value="suggest">Suggest edits</option>
          </select>
          <label className="ask-sr" htmlFor="ask-agent">
            Who answers
          </label>
          <select
            id="ask-agent"
            className="ask-mode"
            value={choice}
            disabled={busy}
            onChange={(e) => {
              if (e.target.value === CONNECT) setConnecting(true);
              else pick(e.target.value as AskBackendChoice);
            }}
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            {keyState === "set" && <option value="api">Claude API key</option>}
            <option value={CONNECT}>Connect…</option>
          </select>
          <span className="ask-composer-spacer" />
          <button type="button" className="ask-icon" aria-label="Open Review" title="Open Review" onClick={() => openReviewPanel()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z" /><path d="M8.5 10.5l2.2 2.2 4.8-4.7" /></svg>
          </button>
          {busy ? (
            <button type="button" className="ask-send" aria-label="Stop" title="Stop" onClick={stopAsking}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" /></svg>
            </button>
          ) : (
            <button type="submit" className="ask-send" aria-label="Send" title="Send" disabled={!draft.trim()}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
            </button>
          )}
        </div>
      </form>

      <div className="ask-footer">
        <label className="ask-toggle" title="Suggestions apply as soon as they arrive. Each one is still a normal edit you can undo.">
          <input type="checkbox" checked={autoApply} onChange={(e) => setAutoApply(e.target.checked)} />
          <span>Auto-apply edits</span>
        </label>
        <span className="ask-composer-spacer" />
        {turns.length > 0 && (
          <button type="button" className="ask-link-quiet" onClick={reset} disabled={busy}>
            Clear chat
          </button>
        )}
        {keyState === "set" && (
          <>
            <button type="button" className="ask-link-quiet" onClick={() => setChangingKey(true)}>
              Change key
            </button>
            <button
              type="button"
              className="ask-link-quiet"
              onClick={() => {
                askKey.clear().then(
                  () => setKeyState("missing"),
                  () => useAskStore.setState({ notice: "Couldn't remove the key from the system keychain. It is still stored; try again." }),
                );
              }}
            >
              Forget key
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export default AskPanel;
