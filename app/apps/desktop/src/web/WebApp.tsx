import { useCallback, useEffect, useId, useMemo, useReducer, useState, type ReactElement } from "react";
import { ApiClient, type SessionInfo } from "../lib/api";
import "../App.css";
import "../components/file-tree.css";
import "./web.css";
import { cacheActionForSession, clearAllDocCache, clearOtherUsersDocCache, indexedDbBackend, type DocCacheBackend } from "./docCache";
import { LiveNote } from "./LiveNote";
import { Toasts } from "../components/Toasts";
import { agoFromIso } from "../components/versionFormat";
import { presenceUser, type ParticipantIdentity } from "../lib/presence/color";
import { useStore } from "../store";
import { canManageVault, drawerReducer, drawerTabNeedsNote, escClosesDrawer } from "./drawer";
import { DrawerAccountRow, NoteDrawer, NoteDrawerToggles } from "./NoteDrawer";
import { webPanelApi } from "./panelApi";
import { bindWebPanelStore, setWebPanelNote, setWebPresence, unbindWebPanelStore } from "./panelStore";
import { startWebVaultPresence, type WebVaultPresence } from "./vaultPresence";
import { presenceV1Enabled } from "../lib/presence/flag";
import type { Participant } from "../lib/presence/participants";
import {
  browserStorage,
  decideEntry,
  decideLanding,
  joinErrorText,
  joinedVaultHref,
  normalizeJoinCode,
  noteHref,
  parseRoute,
  readLastLocation,
  vaultKey,
  writeLastLocation,
  type WebRoute,
  type WebVault,
} from "./routes";
import {
  ancestorPaths,
  findNote,
  firstNote,
  flattenNotes,
  loadTree,
  loadVaults,
  webTreeAccessEntries,
  type WebTreeNode,
} from "./tree";
import { WebSignIn } from "./WebSignIn";

/**
 * Root of the browser build (chosen in `main.tsx` when the platform seam says
 * "web"). The desktop `App` stays untouched: it is built around a vault folder
 * on disk, which a browser tab does not have. This shell reuses the shared
 * pieces that do not need one: the `ApiClient` (cookie session), the
 * CodeMirror editor factory in Reading mode, and the sidebar/tree/editor styles.
 *
 * Desktop-only controls (Choose folder / Open by path, Reveal in Finder, local
 * agents, GitHub sync, the updater) are simply not part of this shell.
 */

interface Location {
  pathname: string;
  search: string;
}

function currentLocation(): Location {
  return { pathname: window.location.pathname, search: window.location.search };
}

export function WebApp() {
  const api = useMemo(() => new ApiClient({ baseUrl: window.location.origin, cookieSession: true }), []);
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [location, setLocation] = useState<Location>(currentLocation);

  const navigate = useCallback((to: string, replace = false) => {
    if (replace) window.history.replaceState(null, "", to);
    else window.history.pushState(null, "", to);
    setLocation(currentLocation());
  }, []);

  useEffect(() => {
    const onPop = () => setLocation(currentLocation());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // The offline copy of opened notes (IndexedDB, one per browser profile).
  const cache = useMemo(() => indexedDbBackend(), []);

  useEffect(() => {
    let cancelled = false;
    api.getSession().then(
      (s) => {
        // Only a CONFIRMED answer touches the cache: signed out → nothing kept;
        // signed in → nobody else's notes kept. A failed check (below) is not
        // a sign-out, so it never wipes edits still waiting to reach the server.
        // Trade-off, on purpose: an EXPIRED session also answers "signed out",
        // so offline edits that never reached the server are lost with it. On
        // a shared computer, leaving one person's notes for the next person to
        // sign in is worse, so expiry clears like a sign-out does.
        const plan = cacheActionForSession(s);
        if (plan.action === "clear-all") void clearAllDocCache(cache).catch(() => {});
        else if (plan.action === "keep-user") void clearOtherUsersDocCache(cache, plan.userId).catch(() => {});
        if (!cancelled) setSession(s);
      },
      () => {
        if (!cancelled) setSession(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  const route = useMemo(() => parseRoute(location.pathname, location.search), [location]);
  const entry = session === undefined ? null : decideEntry(route, session != null, location.pathname);

  useEffect(() => {
    if (entry?.action === "redirect") navigate(entry.to, true);
  }, [entry?.action, entry?.action === "redirect" ? entry.to : null, navigate]);

  if (!entry || entry.action === "redirect") return <div className="booting">Loading…</div>;
  if (entry.action === "sign-in") return <WebSignIn api={api} next={entry.next} />;
  // Sign-out (the drawer's footer): end the Better Auth session, then load the
  // sign-in card afresh. A full load, not a re-render: the open note's cache
  // binding flushes on the way out, and the new page's session check (null,
  // confirmed) is what clears the offline cache, AFTER that flush, exactly as
  // for any signed-out visit. Nothing of this person survives in memory.
  const signOut = async () => {
    await api.signOut();
    unbindWebPanelStore();
    window.location.replace("/sign-in");
  };
  return <WebWorkspace api={api} cache={cache} session={session!} route={route} navigate={navigate} onSignOut={signOut} />;
}

const NO_PARTICIPANTS: Participant[] = [];

type Landing =
  | { status: "loading" }
  | { status: "no-vaults" }
  | { status: "not-found" }
  | { status: "error"; message: string }
  | { status: "open"; vault: WebVault; tree: WebTreeNode[] };

function WebWorkspace({
  api,
  cache,
  session,
  route,
  navigate,
  onSignOut,
}: {
  api: ApiClient;
  cache: DocCacheBackend;
  session: SessionInfo;
  route: WebRoute;
  navigate: (to: string, replace?: boolean) => void;
  onSignOut: () => Promise<void>;
}) {
  const userId = session.user.id;
  const [vaults, setVaults] = useState<WebVault[] | null>(null);
  const [landing, setLanding] = useState<Landing>({ status: "loading" });
  const [vaultsError, setVaultsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadVaults(api).then(
      (v) => !cancelled && setVaults(v),
      (e) => !cancelled && setVaultsError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  const decision = useMemo(
    () => (vaults ? decideLanding(route, vaults, readLastLocation(browserStorage(), userId)) : null),
    [vaults, route, userId],
  );
  const openVaultId = decision?.action === "open" ? decision.vault.id : null;
  const wantedDocId = decision?.action === "open" ? decision.docId : null;

  // Load the tree whenever the vault changes (not on every note click).
  useEffect(() => {
    if (!decision) return;
    if (decision.action !== "open") {
      setLanding({ status: decision.action });
      return;
    }
    const vault = decision.vault;
    let cancelled = false;
    setLanding((prev) => (prev.status === "open" && prev.vault.id === vault.id ? prev : { status: "loading" }));
    loadTree(api, vault.id).then(
      (tree) => !cancelled && setLanding({ status: "open", vault, tree }),
      (e) => !cancelled && setLanding({ status: "error", message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, openVaultId, decision?.action]);

  const open = landing.status === "open" ? landing : null;

  // The vault's participant registry, for registry names/colours on carets
  // (as the desktop store's `participants` + `selfParticipantId`).
  const orgId = open?.vault.organizationId ?? null;
  const [registry, setRegistry] = useState<{ orgId: string; participants: Participant[]; self: string | null } | null>(
    null,
  );
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api.listParticipants(orgId).then(
      (r) => !cancelled && setRegistry({ orgId, ...r }),
      (e) => console.warn("[presence] participants fetch failed", e),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);
  const participants = registry && registry.orgId === orgId ? registry.participants : NO_PARTICIPANTS;
  const identity = useMemo<ParticipantIdentity | null>(() => {
    if (!registry || registry.orgId !== orgId || !registry.self || !presenceV1Enabled()) return null;
    const self = registry.participants.find((p) => p.id === registry.self);
    return self ? { participantId: self.id, name: self.displayName, color: self.color } : null;
  }, [registry, orgId]);
  const note = open && wantedDocId ? findNote(open.tree, wantedDocId) : null;

  // ---- The note drawer (W5b, Option B) ------------------------------------
  const panelApi = useMemo(() => webPanelApi(api), [api]);
  const [drawer, dispatchDrawer] = useReducer(drawerReducer, null);
  const [role, setRole] = useState<{ orgId: string; role: string | null } | null>(null);
  const vaultForPanels = open ? { id: open.vault.id, organizationId: open.vault.organizationId } : null;
  // Bound on first open of the drawer (per vault), not on load: a person who
  // never opens it pays no extra requests.
  const drawerWanted = drawer !== null;
  const [panelsWanted, setPanelsWanted] = useState(false);
  useEffect(() => {
    if (drawerWanted) setPanelsWanted(true);
  }, [drawerWanted]);
  useEffect(() => {
    setPanelsWanted(drawerWanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultForPanels?.id]);
  useEffect(() => {
    if (!vaultForPanels || !panelsWanted) return;
    let cancelled = false;
    void bindWebPanelStore({ panelApi, origin: window.location.origin, session, vault: vaultForPanels }).then(
      (r) => !cancelled && setRole({ orgId: vaultForPanels.organizationId, role: r.role }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelApi, session, vaultForPanels?.id, vaultForPanels?.organizationId, panelsWanted]);
  const panelsReady = role !== null && role.orgId === orgId;
  const canManage = panelsReady && canManageVault(role.role);

  // Who's online in this vault (People), and which note this tab is on.
  const [presence, setPresence] = useState<WebVaultPresence | null>(null);
  useEffect(() => {
    if (!open) return;
    const p = startWebVaultPresence({
      api,
      vaultId: open.vault.id,
      selfUserId: userId,
      name: session.user.name || session.user.email,
      color: presenceUser(userId, session.user.name).color,
      onPeers: (peers) => setWebPresence(peers),
    });
    setPresence(p);
    return () => {
      p.stop();
      setPresence(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, open?.vault.id, userId]);
  const noteDocId = note?.docId ?? null;
  useEffect(() => {
    presence?.setViewing(noteDocId);
  }, [presence, noteDocId]);
  useEffect(() => {
    setWebPanelNote(note ? { docId: note.docId, path: note.path, title: note.label } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.docId, note?.path, note?.label]);
  // History describes the open note: with none left, it closes. Access, People
  // and the footer (Sign out) stay reachable without a note.
  useEffect(() => {
    if (!noteDocId && drawer && drawerTabNeedsNote(drawer)) dispatchDrawer({ type: "close" });
  }, [noteDocId, drawer]);
  const accessEntries = useMemo(() => (open ? webTreeAccessEntries(open.tree) : []), [open]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as Element | null;
      const inEditor = !!target?.closest?.(".cm-editor");
      if (escClosesDrawer({ key: e.key, defaultPrevented: e.defaultPrevented, inEditor, drawerOpen: true })) {
        dispatchDrawer({ type: "close" });
        document.querySelector<HTMLButtonElement>(`[data-drawer-toggle="${drawer}"]`)?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);
  const versionPreview = useStore((s) => s.versionPreview);
  const noteVersions = useStore((s) => s.noteVersions);
  const preview = versionPreview
    ? {
        content: versionPreview.content,
        label:
          versionPreview.label ??
          `Viewing version from ${agoFromIso(noteVersions?.find((v) => v.id === versionPreview.versionId)?.createdAt ?? null, Date.now())} — read-only`,
      }
    : null;

  // A vault with no note in the URL (or a stale last note): show its first one.
  useEffect(() => {
    if (!open || open.vault.id !== openVaultId) return;
    if (wantedDocId && note) return;
    const first = firstNote(open.tree);
    if (first) navigate(noteHref(vaultKey(open.vault), first.docId), true);
  }, [open, openVaultId, wantedDocId, note, navigate]);

  // Remember where this person is, so `/` brings them back here next time.
  useEffect(() => {
    if (open && note) writeLastLocation(browserStorage(), userId, { vaultId: open.vault.id, docId: note.docId });
  }, [open, note, userId]);

  // The URL always names the open note, the way links to it do (the vault's
  // slug when known): `/` and `/v/<id>/…` are replaced by the canonical form.
  useEffect(() => {
    if (!open || !note) return;
    const canonical = noteHref(vaultKey(open.vault), note.docId);
    if (window.location.pathname !== canonical) navigate(canonical, true);
  }, [open, note, route, navigate]);

  const user = { name: session.user.name, email: session.user.email };
  const toggles = (hasNote: boolean) => (
    <NoteDrawerToggles open={drawer} hasNote={hasNote} onToggle={(tab) => dispatchDrawer({ type: "toggle", tab })} />
  );
  const message = (text: string, onJoin?: (code: string) => Promise<void>) => (
    <WorkspaceMessage text={text} user={user} onSignOut={onSignOut} onJoin={onJoin} />
  );
  // A join code from the no-vault screen: join, re-read the vault list, and
  // open the joined vault in place (no page load). A refusal throws to the form.
  const joinWithCode = async (code: string) => {
    const joined = await api.joinVault(code);
    const fresh = await loadVaults(api);
    const href = joinedVaultHref(fresh, joined.organizationId);
    if (!href) throw new Error(`You joined ${joined.name ?? "the vault"}, but it isn't available yet. Try again in a moment.`);
    setVaults(fresh);
    navigate(href);
  };
  if (vaultsError) return message(`Couldn't load your vaults: ${vaultsError}`);
  if (landing.status === "loading") return <div className="booting">Loading…</div>;
  if (landing.status === "no-vaults") {
    return message("You're not a member of any vault yet. Ask a teammate to invite you.", joinWithCode);
  }
  if (landing.status === "not-found") return message("That vault isn't one of yours.");
  if (landing.status === "error") return message(`Couldn't load this vault: ${landing.message}`);

  const { vault, tree } = landing;
  const notes = flattenNotes(tree);
  return (
    <div className="app-shell">
      <div className="app web-workspace">
        <aside className="sidebar web-sidebar" aria-label="Notes">
          <div className="sidebar-header">
            <div className="sidebar-header-main">
              <span className="vault-name" title={vault.name}>
                {vault.name}
              </span>
            </div>
          </div>
          <WebTree
            nodes={tree}
            selectedDocId={note?.docId ?? null}
            onOpen={(docId) => navigate(noteHref(vaultKey(vault), docId))}
          />
        </aside>
        <main className={`main web-main${drawer ? " has-drawer" : ""}`}>
          <div className="editor-wrap">
            {note ? (
              <LiveNote
                key={note.docId}
                api={api}
                cache={cache}
                userId={userId}
                userName={session.user.name}
                identity={identity}
                participants={participants}
                vaultId={vault.id}
                docId={note.docId}
                title={note.label}
                path={note.path}
                notes={notes}
                onOpenNote={(docId) => navigate(noteHref(vaultKey(vault), docId))}
                headerTools={toggles(true)}
                versionPreview={drawer === "history" ? preview : null}
              />
            ) : wantedDocId && firstNote(tree) ? null : (
              // The same icons as beside a note's title, so the drawer (People,
              // Access, and Sign out in its footer) is reachable with no note.
              <div className="web-empty-note">
                <div className="web-note-head">{toggles(false)}</div>
                <div className="editor-empty">
                  <p>{wantedDocId ? "This note isn't available." : "This vault has no notes yet."}</p>
                </div>
              </div>
            )}
          </div>
          {drawer && (
            <NoteDrawer
              ready={panelsReady}
              tab={drawer}
              onSelect={(tab) => dispatchDrawer({ type: "select", tab })}
              onClose={() => {
                const was = drawer;
                dispatchDrawer({ type: "close" });
                document.querySelector<HTMLButtonElement>(`[data-drawer-toggle="${was}"]`)?.focus();
              }}
              docId={note?.docId ?? null}
              notePath={note?.path ?? null}
              vaultId={vault.id}
              canManage={canManage}
              accessEntries={accessEntries}
              user={user}
              onSignOut={onSignOut}
            />
          )}
        </main>
      </div>
      <Toasts />
    </div>
  );
}

/**
 * A screen with no vault to open. It has no note area for the drawer, so the
 * drawer footer's account row (with Sign out) sits under the message. With
 * `onJoin` (a person in no vault at all) a join-code form sits between them.
 */
function WorkspaceMessage({
  text,
  user,
  onSignOut,
  onJoin,
}: {
  text: string;
  user: { name: string; email: string };
  onSignOut: () => Promise<void>;
  onJoin?: (code: string) => Promise<void>;
}) {
  return (
    <div className="web-message">
      <div className="web-message-card">
        <p role="status">{text}</p>
        {onJoin && <JoinCodeForm onJoin={onJoin} />}
        <div className="web-drawer-foot web-message-account">
          <DrawerAccountRow user={user} onSignOut={onSignOut} />
        </div>
      </div>
    </div>
  );
}

/** "Have a join code?": the desktop's Join with a code step, inline. */
function JoinCodeForm({ onJoin }: { onJoin: (code: string) => Promise<void> }) {
  const id = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = code.trim();
  const submit = async () => {
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onJoin(trimmed);
    } catch (e) {
      setError(joinErrorText(e));
      setBusy(false);
    }
  };
  return (
    <form
      className="web-join"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="web-join-title" htmlFor={`${id}-code`}>
        Have a join code?
      </label>
      <div className="web-join-row">
        <input
          id={`${id}-code`}
          className="web-join-input"
          placeholder="K7MPX2RA"
          value={code}
          spellCheck={false}
          autoCapitalize="characters"
          autoCorrect="off"
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
          onChange={(e) => {
            setCode(normalizeJoinCode(e.target.value));
            if (error) setError(null);
          }}
        />
        <button type="submit" className="primary web-join-submit" disabled={busy || !trimmed}>
          {busy ? "Joining…" : "Join vault"}
        </button>
      </div>
      {error && (
        <p className="web-join-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
      <p className="web-join-hint" id={`${id}-hint`}>
        Vault owners and admins find the code in Vault settings, Members.
      </p>
    </form>
  );
}

const ICON_NOTE = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </svg>
);
const ICON_FOLDER = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

function WebTree({
  nodes,
  selectedDocId,
  onOpen,
}: {
  nodes: WebTreeNode[];
  selectedDocId: string | null;
  onOpen: (docId: string) => void;
}) {
  const selectedPath = useMemo(() => {
    if (!selectedDocId) return null;
    return findNote(nodes, selectedDocId)?.path ?? null;
  }, [nodes, selectedDocId]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  // Opening a note inside a collapsed folder expands its ancestors.
  useEffect(() => {
    if (!selectedPath) return;
    const ancestors = ancestorPaths(selectedPath);
    setCollapsed((prev) => {
      if (!ancestors.some((p) => prev.has(p))) return prev;
      const next = new Set(prev);
      for (const p of ancestors) next.delete(p);
      return next;
    });
  }, [selectedPath]);

  const rows: ReactElement[] = [];
  const walk = (list: WebTreeNode[], depth: number) => {
    for (const node of list) {
      const indent = { paddingLeft: 12 + depth * 16 };
      if (node.kind === "folder") {
        const isOpen = !collapsed.has(node.path);
        rows.push(
          <div
            key={`d:${node.path}`}
            className="tree-row is-dir"
            style={indent}
            role="treeitem"
            aria-expanded={isOpen}
            tabIndex={0}
            onClick={() =>
              setCollapsed((prev) => {
                const next = new Set(prev);
                if (next.has(node.path)) next.delete(node.path);
                else next.add(node.path);
                return next;
              })
            }
          >
            <span className="tree-glyph" aria-hidden="true">
              {ICON_FOLDER}
            </span>
            <span className="tree-label">{node.label}</span>
          </div>,
        );
        if (isOpen) walk(node.children, depth + 1);
      } else {
        const selected = node.docId === selectedDocId;
        rows.push(
          <div
            key={`n:${node.docId}`}
            className={`tree-row${selected ? " selected" : ""}`}
            style={indent}
            role="treeitem"
            aria-selected={selected}
            data-doc-id={node.docId}
            title={node.path}
            tabIndex={0}
            onClick={() => onOpen(node.docId)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpen(node.docId);
              }
            }}
          >
            <span className="tree-glyph" aria-hidden="true">
              {ICON_NOTE}
            </span>
            <span className="tree-label">{node.label}</span>
          </div>,
        );
      }
    }
  };
  walk(nodes, 0);

  return (
    <div className="web-tree" role="tree" aria-label="Notes">
      {rows}
    </div>
  );
}
