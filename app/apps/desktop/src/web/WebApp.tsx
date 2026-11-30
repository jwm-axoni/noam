import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiClient, type CommentAnchor, type SessionInfo } from "../lib/api";
import "../App.css";
import "../components/file-tree.css";
import "./web.css";
import {
  cacheActionForSession,
  clearAllDocCache,
  clearOtherUsersDocCache,
  indexedDbBackend,
  type DocCacheBackend,
} from "./docCache";
import { useLocalVault } from "./localNotes";
import {
  LiveNote,
  type LiveEditHandle,
  type LiveSelectionAsk,
  type SelectionAskSession,
} from "./LiveNote";
import { Toasts } from "../components/Toasts";
import { agoFromIso } from "../components/versionFormat";
import { presenceUser, type ParticipantIdentity } from "../lib/presence/color";
import { useStore } from "../store";
import {
  canManageVault,
  DRAWER_TABS,
  drawerReducer,
  drawerTabNeedsNote,
  escClosesDrawer,
  type DrawerTab,
} from "./drawer";
import {
  DRAWER_TAB_TITLE,
  DrawerAccountRow,
  NoteDrawer,
  NoteRail,
} from "./NoteDrawer";
import { AskPanel } from "./AskPanel";
import {
  useAskStatus,
  useAskThreads,
  type AskStatusLoad,
  type LocalAskRunner,
} from "./AskShared";
import {
  ownToolsAllowedNow,
  refreshLocalAskFacts,
  useLocalAskRoute,
  type LocalAskHost,
} from "./localAsk";
import { localAskStatus } from "./localAskModel";
import { useNoteReads } from "./noteReads";
import { PageAsk } from "./PageAsk";
import { SelectionAsk } from "./SelectionAsk";
import { selectionAskOffered } from "./selectionAskModel";
import { isAskShortcut, pageAskVisible } from "./pageAskModel";
import {
  useNoteVerification,
  VerificationByline,
  VerificationDialog,
  VerifiedEditControl,
} from "./Verification";
import {
  editVerifiedFor,
  recheckAfterDone,
  verifiedLockUi,
} from "./verificationModel";
import { PageInfoPanel } from "./PageInfoPanel";
import {
  ActivityPanel,
  ACTIVITY_ICON,
  HelpfulThumbs,
  usePublishedView,
} from "./PageActivity";
import { UsagePage } from "./UsagePage";
import { SystemPage } from "./SystemPage";
import { PropertiesSidePanel } from "./PropertiesSidePanel";
import { typeRelationKeys } from "./relationsModel";
import { CommentsPanel, useNoteComments } from "./CommentsPanel";
import {
  threadCounts,
  type MentionCandidate,
  type Placement,
  type ThreadTab,
} from "./commentsModel";
import { resolveWikilink } from "./links";
import {
  NoteTopBar,
  QuickOpen,
  SidebarTop,
  ICON,
  type MenuItem,
} from "./WebChrome";
import { opensSearch, createUntitledNote } from "./shell";
import { readPropertiesMode, writePropertiesMode } from "../lib/prefs";
import type { PropertiesMode } from "../lib/editor/frontmatter";
import { toast } from "../lib/toast";
import { seedFrontmatter } from "./viewsModel";
import { webPanelApi } from "./panelApi";
import {
  bindWebPanelStore,
  setWebPanelNote,
  setWebPresence,
  unbindWebPanelStore,
} from "./panelStore";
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
  reviewHref,
  factoryHref,
  settingsHref,
  spaceSettingsHref,
  spaceVerifiedHref,
  VAULT_SETTINGS_ROWS,
  vaultHref,
  homeHref,
  vaultKey,
  writeLastLocation,
  kbHref,
  type SettingsTab,
  isPersonalSettingsTab,
  type WebRoute,
  type WebVault,
} from "./routes";
import {
  findNote,
  flattenFolders,
  flattenNotes,
  loadTree,
  loadVaults,
  webTreeAccessEntries,
  type WebTreeNode,
} from "./tree";
import { WebSignIn } from "./WebSignIn";
import { MacFoldersBand } from "./MacFoldersBand";
import type { MacFoldersHost } from "./macFolders";
import { childPath } from "./macFoldersModel";
import {
  defaultBrowserHost,
  useWebHost,
  WebHostContext,
  type ShellLocation,
  type WebHost,
} from "./host";
import { INBOX_ICON, useNeedsReview } from "./ReviewPage";
import { InboxColumn, useToSort } from "./Inbox";
import { inboxBadge } from "./inboxModel";
import { HomePage } from "./HomePage";
import { HomeSubPageView, homeSubPageLabel } from "./HomeSections";
import { TeamHome, useTeamHome } from "./TeamHome";
import { homeTrail } from "./teamHomeModel";
import { FeaturesPage } from "./FeaturesPage";
import { GovernancePage } from "./GovernancePage";
import { NoteListColumn, type ListSource } from "./NoteListColumn";
import { BookOpenCheck, Folder, House, PanelLeftOpen } from "lucide-react";
import { IconPicker } from "./IconPicker";
import {
  iconSaveError,
  settledIconEdits,
  shownIcon,
  type IconColor,
  type ShownIcon,
} from "./iconModel";
import { KnowledgeBaseHome, type KbHomeState } from "./KnowledgeBaseHome";
import { kbListItems, sectionPath, type KbSection } from "./kbHomeModel";
import type { SectionActions } from "./KbSections";
import { spacePending } from "./listViewModel";
import { SidebarSections, useScopedTypes, useSidebarData } from "./WebSidebar";
import {
  buildSpaces,
  listInSpace,
  upgradeTeamList,
  newNoteFolder,
  parseSpaceKey,
  resolveSpace,
  scopeFeed,
  spaceScope,
  type Space,
} from "./spacesModel";
import {
  DRAWN_SECTIONS,
  rememberedSelection,
  restoreSelection,
  type ListSelection,
} from "./sidebarModel";
import type {
  NoteListIcon,
  PageType,
  SavedFilter,
  SidebarPrefs,
} from "../lib/sidebarTypes";
import { ShareButton, SharePopover, useNoteSharing } from "./SharePopover";
import { isStarred, planStar, starredRows } from "./shareModel";
import { isAdminRole } from "./featuresModel";
import {
  FactoryReviewPage,
  FactorySidebar,
  useFactoryData,
} from "./FactoryReview";
import { defaultRequest } from "./factoryReviewModel";
import { MySettingsPage } from "./MySettingsPage";
import { KnowledgeBaseSettingsPage } from "./KnowledgeBaseSettingsPage";
import { SpaceVerifiedPage } from "./SpaceVerifiedPage";
import { spaceSettingsEntry } from "./renameReviewModel";
import type { RenameReviewView } from "../lib/verificationTypes";
import { spaceSettingsTarget } from "./kbSettingsModel";
import type { KnowledgeBaseListItem } from "../lib/knowledgeBaseTypes";
import { HelperPrefsProvider } from "./HelperPrefs";
import { AdminConnectionsPage } from "./AdminConnectionsPage";
import { MyConnectionsPage } from "./MyConnectionsPage";
import { HelperSettingsPage, HelperWindow } from "./HelperEditor";
import { GeneralPage } from "./GeneralPage";
import { MembersPage } from "./MembersPage";
import { GroupsPage } from "./GroupsPage";
import { ManagedPage } from "./ManagedPage";
import { ServicePage } from "./ServicePage";
import { EgressPage } from "./EgressPage";
import { BillingPage } from "./BillingPage";
import { parseEgressTab } from "./egressModel";
import { MoveToTeamDialog } from "./MoveToTeam";
import { ExportDialog } from "./ExportDialog";
import { FilterDialog, useSavedFilters } from "./Filters";
import { TypeDialog, usePageTypes } from "./Types";
import {
  typeDefOf,
  typeKeyOf,
  typeNameProblem,
  typeSeedKeys,
  typeSummary,
} from "./typesModel";
import { DatabaseView, NewDatabaseDialog } from "./DatabasePage";
import { databaseSeed, typeChoices } from "./databaseModel";
import {
  DeletePageDialog,
  MovePageDialog,
  RenamePageDialog,
  RowMenu,
  type RowTarget,
} from "./RowMenu";
import {
  duplicateError,
  pageLink,
  renameError,
  type RowAction,
} from "./rowMenuModel";
import { parentFolder } from "./exportModel";
import { inSpace, moveTargets } from "./mySettingsModel";
import { setPageWidth, togglePageWidth, usePageWidth } from "./pageWidth";
import {
  getSidebarRail,
  isRailShortcut,
  RAIL_PHONE_QUERY,
  railApplies,
  railButtonLabel,
  railShortcutLabel,
  setSidebarRail,
  useRailPhone,
  useSidebarRail,
} from "./sidebarRail";
import { useRailTips } from "./SidebarRailMenu";
import { noteLabel } from "../lib/notePath";
import {
  KbActions,
  PublishToKbDialog,
  KbByline,
  KbChangesDialog,
  KbOutline,
  KbPublishedDoc,
  KbSteps,
  KbSwitch,
  markSpecs,
  useEditorOutlineSource,
  useKbChangesRefresh,
  useKbTreeState,
  useKnowledgeBases,
  useNoteKb,
  type OutlineSource,
} from "./KnowledgeBase";
import {
  actionsFor,
  kbCrumbs,
  inKnowledgeBasePath,
  kbForSpace,
  linkableNotes,
  publishTargets,
  sideFor,
  type KbSide,
} from "./kbModel";
import { Avatar } from "../components/Avatar";

/** The open page as the row menu's windows take it (Rename, Move to…, Delete in the ⋯ menu). */
function pageTarget(n: {
  docId: string;
  path: string;
  label: string;
}): RowTarget {
  return { docId: n.docId, path: n.path, label: n.label };
}

function folderPathById(
  nodes: readonly WebTreeNode[],
  id: string,
): string | null {
  for (const n of nodes) {
    if (n.kind !== "folder") continue;
    if (n.id === id) return n.path;
    const hit = folderPathById(n.children, id);
    if (hit) return hit;
  }
  return null;
}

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

/**
 * The browser shell. In a tab served by the Noam server it needs nothing: the
 * page's origin is the server, the session is the HttpOnly cookie and the URL
 * path is the route. The Mac app runs these same screens (`DesktopWebApp`)
 * and passes what differs: its host (hash routes, links on the server's
 * address, the default browser for outside URLs), the bearer-token client
 * from the keychain, its own sign-in card and its own sign-out.
 */
export interface WebAppProps {
  host?: WebHost;
  api?: ApiClient;
  /** The sign-in page, given `next` and a callback that re-checks the session once signed in. */
  renderSignIn?: (input: {
    next: string | null;
    onSignedIn: () => void;
  }) => ReactNode;
  /** End the session (default: Better Auth's sign-out on `api`). */
  signOut?: () => Promise<void>;
  /** The Mac app's Folders section (macFolders.ts). A browser tab has none, so the section is not drawn. */
  macFolders?: MacFoldersHost;
  /** The Mac app's local Claude Code and Codex (Ask on this Mac, localAsk.ts). A browser tab has none. */
  localAsk?: LocalAskHost;
}

export function WebApp({
  host: givenHost,
  api: givenApi,
  renderSignIn,
  signOut: endSession,
  macFolders,
  localAsk,
}: WebAppProps = {}) {
  const host = useMemo(() => givenHost ?? defaultBrowserHost(), [givenHost]);
  const api = useMemo(
    () =>
      givenApi ??
      new ApiClient({ baseUrl: window.location.origin, cookieSession: true }),
    [givenApi],
  );
  const [session, setSession] = useState<SessionInfo | null | undefined>(
    undefined,
  );
  // Bumped by a host's own sign-in (the Mac app's), so the session is read again.
  const [sessionCheck, setSessionCheck] = useState(0);
  const [location, setLocation] = useState<ShellLocation>(() =>
    host.readLocation(),
  );

  const navigate = useCallback(
    (to: string, replace = false) => {
      host.go(to, replace);
      setLocation(host.readLocation());
    },
    [host],
  );

  useEffect(
    () => host.subscribe(() => setLocation(host.readLocation())),
    [host],
  );

  // The browser shell's calm palette (web.css) keys off this attribute.
  useEffect(() => {
    document.documentElement.setAttribute("data-shell", "web");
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
        if (plan.action === "clear-all")
          void clearAllDocCache(cache).catch(() => {});
        else if (plan.action === "keep-user")
          void clearOtherUsersDocCache(cache, plan.userId).catch(() => {});
        if (!cancelled) setSession(s);
      },
      () => {
        if (!cancelled) setSession(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, sessionCheck]);

  const route = useMemo(
    () => parseRoute(location.pathname, location.search),
    [location],
  );
  const entry =
    session === undefined
      ? null
      : decideEntry(route, session != null, location.pathname);

  useEffect(() => {
    if (entry?.action === "redirect") navigate(entry.to, true);
  }, [entry?.action, entry?.action === "redirect" ? entry.to : null, navigate]);

  if (!entry || entry.action === "redirect")
    return <div className="booting">Loading…</div>;
  if (entry.action === "sign-in") {
    return renderSignIn ? (
      <>
        {renderSignIn({
          next: entry.next,
          onSignedIn: () => setSessionCheck((n) => n + 1),
        })}
      </>
    ) : (
      <WebSignIn api={api} next={entry.next} />
    );
  }
  // Sign-out (the vault menu, or the no-vault message): end the Better Auth session, then load the
  // sign-in card afresh. A full load, not a re-render: the open note's cache
  // binding flushes on the way out, and the new page's session check (null,
  // confirmed) is what clears the offline cache, AFTER that flush, exactly as
  // for any signed-out visit. Nothing of this person survives in memory.
  // In a tab, a sign-out the server did not take leaves the page as it is: the
  // cookie session is still good, and a fresh sign-in card would only make it
  // look signed out. The Mac app's `endSession` has dropped the keychain token
  // whatever the server said, so there the page leaves either way.
  const signOut = async () => {
    if (!endSession) await api.signOut();
    else {
      try {
        await endSession();
      } finally {
        unbindWebPanelStore();
        host.leaveAfterSignOut();
      }
      return;
    }
    unbindWebPanelStore();
    host.leaveAfterSignOut();
  };
  // Your helper's prefs load once per signed-in person and are shared by every surface that draws or edits it.
  return (
    <WebHostContext.Provider value={host}>
      <HelperPrefsProvider api={api} userId={session!.user.id}>
        <WebWorkspace
          api={api}
          cache={cache}
          session={session!}
          route={route}
          navigate={navigate}
          onSignOut={signOut}
          macFolders={macFolders}
          localAsk={localAsk}
        />
      </HelperPrefsProvider>
    </WebHostContext.Provider>
  );
}

const NO_PARTICIPANTS: Participant[] = [];

/** Settings › System: a server rack, drawn like the other outline icons. */
const SYSTEM_ICON = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3" y="4" width="18" height="7" rx="2" />
    <rect x="3" y="13" width="18" height="7" rx="2" />
    <path d="M7 7.5h.01M7 16.5h.01" />
  </svg>
);

/** The Vault settings rows' icons, as the picked mockup draws them. */
const SETTINGS_ICON: Record<SettingsTab, ReactNode> = {
  me: ICON.person,
  helper: ICON.sparkle,
  "my-connections": ICON.plug,
  general: ICON.gear,
  members: ICON.users,
  groups: ICON.grid,
  managed: ICON.folderLock,
  usage: ACTIVITY_ICON,
  service: ICON.agent,
  connections: ICON.plug,
  egress: ICON.check,
  governance: ICON.shield,
  features: ICON.sliders,
  system: SYSTEM_ICON,
  billing: ICON.card,
};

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
  macFolders,
  localAsk,
}: {
  api: ApiClient;
  cache: DocCacheBackend;
  session: SessionInfo;
  route: WebRoute;
  navigate: (to: string, replace?: boolean) => void;
  onSignOut: () => Promise<void>;
  macFolders?: MacFoldersHost;
  localAsk?: LocalAskHost;
}) {
  const userId = session.user.id;
  const webHost = useWebHost();
  const [vaults, setVaults] = useState<WebVault[] | null>(null);
  const [landing, setLanding] = useState<Landing>({ status: "loading" });
  const [vaultsError, setVaultsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadVaults(api).then(
      (v) => !cancelled && setVaults(v),
      (e) =>
        !cancelled &&
        setVaultsError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  const decision = useMemo(
    () =>
      vaults
        ? decideLanding(
            route,
            vaults,
            readLastLocation(browserStorage(), userId),
          )
        : null,
    [vaults, route, userId],
  );
  const vaultOpen =
    decision?.action === "open" ||
    decision?.action === "review" ||
    decision?.action === "kb" ||
    decision?.action === "home" ||
    decision?.action === "settings" ||
    decision?.action === "factory" ||
    decision?.action === "space-settings";
  const openVaultId = vaultOpen ? decision.vault.id : null;
  const wantedDocId = decision?.action === "open" ? decision.docId : null;
  const showReview = decision?.action === "review";
  /** The knowledge base front page of the picked space. */
  const showKb = decision?.action === "kb";
  const showHome = decision?.action === "home";
  /** Home's own pages: "See all", "All news", "Recent changes". */
  const homePage = decision?.action === "home" ? decision.page : null;
  const showSettings = decision?.action === "settings";
  const factoryRoute = decision?.action === "factory" ? decision : null;
  const showFactory = factoryRoute !== null;
  const spaceSettingsRoute =
    decision?.action === "space-settings" ? decision : null;
  const showSpaceSettings = spaceSettingsRoute !== null;
  /** A page that isn't a note: no note rail, no ⋯ note tools. */
  const isPage =
    showReview ||
    showHome ||
    showKb ||
    showSettings ||
    showFactory ||
    showSpaceSettings;
  const landingKind = decision ? (vaultOpen ? "vault" : decision.action) : null;

  // Load the tree whenever the vault changes (not on every note click).
  useEffect(() => {
    if (!decision) return;
    if (
      decision.action !== "open" &&
      decision.action !== "review" &&
      decision.action !== "kb" &&
      decision.action !== "home" &&
      decision.action !== "settings" &&
      decision.action !== "factory" &&
      decision.action !== "space-settings"
    ) {
      setLanding({ status: decision.action });
      return;
    }
    const vault = decision.vault;
    let cancelled = false;
    setLanding((prev) =>
      prev.status === "open" && prev.vault.id === vault.id
        ? prev
        : { status: "loading" },
    );
    loadTree(api, vault.id).then(
      (tree) => !cancelled && setLanding({ status: "open", vault, tree }),
      (e) =>
        !cancelled &&
        setLanding({
          status: "error",
          message: e instanceof Error ? e.message : String(e),
        }),
    );
    return () => {
      cancelled = true;
    };
    // A note ↔ inbox switch in one vault keeps its tree: both count as "vault".
  }, [api, openVaultId, landingKind]);

  const open = landing.status === "open" ? landing : null;

  // Re-read the tree in place (after New note), keeping the vault open.
  const reloadTree = async (vault: WebVault) => {
    const tree = await loadTree(api, vault.id);
    setLanding((prev) =>
      prev.status === "open" && prev.vault.id === vault.id
        ? { status: "open", vault, tree }
        : prev,
    );
    return tree;
  };

  // The vault's participant registry, for registry names/colours on carets
  // (as the desktop store's `participants` + `selfParticipantId`).
  const orgId = open?.vault.organizationId ?? null;
  // The Mac app: start this vault's folder on this Mac and its sync to `.md`
  // files (`./localNotes`). Nothing in a tab.
  useLocalVault(orgId);
  const [registry, setRegistry] = useState<{
    orgId: string;
    participants: Participant[];
    self: string | null;
  } | null>(null);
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
  const participants =
    registry && registry.orgId === orgId
      ? registry.participants
      : NO_PARTICIPANTS;
  const review = useNeedsReview(api, orgId);
  // Coming back to the inbox (after editing a page, say) re-reads it.
  const reloadReview = review.reload;
  useEffect(() => {
    if (showReview) reloadReview();
  }, [showReview, reloadReview]);
  // The caller's role in this org, from what they see (any member may ask):
  // owners and admins get the Settings link.
  const [myRole, setMyRole] = useState<{
    orgId: string;
    role: string;
    enabled: string[] | null;
  } | null>(null);
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api.featuresMe(orgId).then(
      (r) =>
        !cancelled &&
        setMyRole({
          orgId,
          role: r.role,
          enabled: Array.isArray(r.enabled) ? r.enabled : null,
        }),
      () => !cancelled && setMyRole({ orgId, role: "unknown", enabled: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);
  const isVaultAdmin =
    myRole !== null && myRole.orgId === orgId && isAdminRole(myRole.role);
  // My notes: the person's private folder in this vault. The server makes it
  // on first ask (idempotent), so it is asked once per vault while the feature is on.
  const myNotesOn = !!(
    myRole &&
    myRole.orgId === orgId &&
    myRole.enabled?.includes("personal_space")
  );
  const [space, setSpace] = useState<{
    vaultId: string;
    folderId: string;
    path: string;
  } | null>(null);
  // The vault whose My notes ask has answered (made or refused): until then a remembered My notes pick is still on its way.
  const [spaceAsked, setSpaceAsked] = useState<string | null>(null);
  const [spaceBusy, setSpaceBusy] = useState(false);
  const ensureSpace = useCallback(
    async (vaultId: string) => {
      const r = await api.ensurePersonalSpace(vaultId);
      const next = { vaultId, folderId: r.folderId, path: r.path };
      setSpace(next);
      return next;
    },
    [api],
  );
  useEffect(() => {
    if (!myNotesOn || !openVaultId) return;
    let cancelled = false;
    api.ensurePersonalSpace(openVaultId).then(
      (r) => {
        if (cancelled) return;
        setSpace({ vaultId: openVaultId, folderId: r.folderId, path: r.path });
        setSpaceAsked(openVaultId);
      },
      () => {
        /* a frozen root or a refusal: the row still offers it, and says why on click */
        if (!cancelled) setSpaceAsked(openVaultId);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, myNotesOn, openVaultId]);
  const mySpace = space && space.vaultId === openVaultId ? space : null;
  // A name saved on Your settings shows everywhere at once, before the next session read.
  const [savedName, setSavedName] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [publishingToKb, setPublishingToKb] = useState(false);
  const [exporting, setExporting] = useState(false);
  // The list's right-click menu, and the one window an action of it has open.
  const [rowMenu, setRowMenu] = useState<{
    target: RowTarget;
    at: { x: number; y: number };
  } | null>(null);
  const [rowDialog, setRowDialog] = useState<{
    kind: "rename" | "move" | "delete" | "export";
    target: RowTarget;
  } | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const sidebarData = useSidebarData(api, orgId, openVaultId, isVaultAdmin);
  const factoryData = useFactoryData(
    api,
    openVaultId,
    orgId,
    factoryRoute?.factoryId ?? null,
  );
  // A factory opened with no request named shows the newest one to review.
  const factoryRows =
    factoryData.requests.status === "ready" ? factoryData.requests.value : null;
  useEffect(() => {
    if (!factoryRoute || factoryRoute.requestId || !factoryRows) return;
    // Rows from the factory open before this one can still be on screen until
    // this one's list lands: only pick from rows that belong to it.
    const pick = defaultRequest(
      factoryRows.filter((r) => r.factoryId === factoryRoute.factoryId),
    );
    if (pick)
      navigate(
        factoryHref(
          vaultKey(factoryRoute.vault),
          factoryRoute.factoryId,
          pick.id,
        ),
        true,
      );
  }, [factoryRoute, factoryRows, navigate]);
  // The middle list column's selection, remembered per vault on this device.
  const [listSel, setListSel] = useState<{
    vaultId: string;
    list: ListSelection | null;
  } | null>(null);
  useEffect(() => {
    if (!openVaultId) return;
    let stored: ListSelection | null = null;
    try {
      stored = restoreSelection(
        JSON.parse(
          localStorage.getItem(`noam.web.list.${openVaultId}`) ?? "null",
        ),
        userId,
      );
    } catch {
      stored = null;
    }
    setListSel({ vaultId: openVaultId, list: stored });
  }, [openVaultId, userId]);
  const rawList =
    listSel && listSel.vaultId === openVaultId ? listSel.list : null;
  // On a phone the list and the page share one screen: the list is in front
  // right after it is chosen, and steps behind once anything else opens.
  const [listUp, setListUp] = useState(false);
  const keepListUp = useRef(false);
  useEffect(() => {
    if (keepListUp.current) keepListUp.current = false;
    else setListUp(false);
  }, [location.pathname]);
  // Bumped on every pick, so a list remembered as Table/Board opens wide again.
  const [listSignal, setListSignal] = useState(0);
  const [homeSignal, setHomeSignal] = useState(0);
  const chooseList = (next: ListSelection | null) => {
    if (!openVaultId) return;
    setListSignal((n) => n + 1);
    setListSel({ vaultId: openVaultId, list: next });
    setListUp(next !== null);
    try {
      if (next)
        localStorage.setItem(
          `noam.web.list.${openVaultId}`,
          JSON.stringify(rememberedSelection(next, userId)),
        );
      else localStorage.removeItem(`noam.web.list.${openVaultId}`);
    } catch {
      /* private window: the choice lasts this visit */
    }
  };
  // The Inbox is a list too (picked option A): it takes the middle column on its own URL, and stays
  // beside a page opened from it until a list is chosen or another kind of page opens.
  const [inboxKept, setInboxKept] = useState(false);
  useEffect(() => {
    if (isPage && !showReview) setInboxKept(false);
  }, [isPage, showReview]);
  const showInbox = showReview || (inboxKept && !isPage);
  // Settings have their own list; everywhere else the column sits beside the page.
  // The knowledge base front page is a full page too: its list opens with the first page picked from it.
  const showList =
    rawList !== null &&
    !showSettings &&
    !showInbox &&
    !showKb &&
    !showFactory &&
    !showSpaceSettings;
  const identity = useMemo<ParticipantIdentity | null>(() => {
    if (
      !registry ||
      registry.orgId !== orgId ||
      !registry.self ||
      !presenceV1Enabled()
    )
      return null;
    const self = registry.participants.find((p) => p.id === registry.self);
    return self
      ? { participantId: self.id, name: self.displayName, color: self.color }
      : null;
  }, [registry, orgId]);
  const note = open && wantedDocId ? findNote(open.tree, wantedDocId) : null;

  // ---- Star + Share (picked option B) ---------------------------------------
  // A star is a sidebar pin; the PUT answer replaces what the sidebar draws.
  const [prefsOverride, setPrefsOverride] = useState<{
    orgId: string;
    prefs: SidebarPrefs;
  } | null>(null);
  const sidebarPrefs =
    prefsOverride && prefsOverride.orgId === orgId
      ? prefsOverride.prefs
      : sidebarData.prefs;

  // ---- Spaces (picked B1 cards, switching like A2) ---------------------------
  // Three kinds only: the company (this vault), the teams the person is in, and
  // My notes. The picked one scopes the sidebar and the list, remembered per vault.
  const [spacePick, setSpacePick] = useState<{
    vaultId: string;
    key: string | null;
  } | null>(null);
  useEffect(() => {
    if (!openVaultId) return;
    let stored: string | null = null;
    try {
      stored = parseSpaceKey(
        JSON.parse(
          localStorage.getItem(`noam.web.space.${openVaultId}`) ?? "null",
        ),
      );
    } catch {
      stored = null;
    }
    setSpacePick({ vaultId: openVaultId, key: stored });
  }, [openVaultId]);
  const spaces = useMemo(() => {
    if (!open) return null;
    const all = flattenNotes(open.tree).filter((n) => !n.hidden).length;
    return buildSpaces({
      vaultId: open.vault.id,
      vaultName: open.vault.name,
      companyCount: all,
      // The team tree's spaces; the flat team list only if that read failed (an older server).
      teams:
        sidebarData.teamSpacesSettled && !sidebarData.teamSpaces
          ? sidebarData.teams
          : null,
      teamSpaces: sidebarData.teamSpaces,
      personal:
        myNotesOn && mySpace
          ? { folderId: mySpace.folderId, path: mySpace.path }
          : null,
      tree: open.tree,
    });
  }, [
    open,
    sidebarData.teams,
    sidebarData.teamSpaces,
    sidebarData.teamSpacesSettled,
    myNotesOn,
    mySpace,
  ]);
  const currentSpace = spaces
    ? resolveSpace(
        spaces,
        spacePick && spacePick.vaultId === openVaultId ? spacePick.key : null,
      )
    : null;
  // Knowledge bases, for the space menu's "Space settings" (only the ones this person manages).
  const [kbList, setKbList] = useState<{
    orgId: string;
    items: KnowledgeBaseListItem[];
  } | null>(null);
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api.listKnowledgeBases(orgId).then(
      (items) => !cancelled && setKbList({ orgId, items }),
      // An older server has no list: the menu just leaves the item out.
      () => !cancelled && setKbList({ orgId, items: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);
  const spaceSettingsFor = openVaultId
    ? spaceSettingsTarget(
        kbList && kbList.orgId === orgId ? kbList.items : null,
        currentSpace,
        openVaultId,
      )
    : null;
  // Space settings › Verified pages exists for every company or team space, knowledge base or not: the
  // space menu offers it to whoever may change it (`canManage` on its GET).
  const spaceGroupId =
    currentSpace?.kind === "team" ? (currentSpace.groupId ?? null) : null;
  const spaceKey =
    openVaultId && currentSpace && currentSpace.kind !== "personal"
      ? `${openVaultId}|${spaceGroupId ?? ""}`
      : null;
  const [spaceRename, setSpaceRename] = useState<{
    key: string;
    view: RenameReviewView;
  } | null>(null);
  useEffect(() => {
    if (
      !spaceKey ||
      !openVaultId ||
      (currentSpace?.kind === "team" && !spaceGroupId)
    )
      return;
    let cancelled = false;
    api.getRenameReview(openVaultId, spaceGroupId).then(
      (view) => !cancelled && setSpaceRename({ key: spaceKey, view }),
      // An older server has no such route: the menu leaves the item out.
      () => !cancelled && setSpaceRename(null),
    );
    return () => {
      cancelled = true;
    };
  }, [api, spaceKey, openVaultId, spaceGroupId, currentSpace?.kind]);
  const spaceEntry = spaceSettingsEntry(
    spaceSettingsFor,
    spaceRename && spaceRename.key === spaceKey ? spaceRename.view : null,
  );
  // Bumped a moment after a seed is typed, once the server has indexed it: the list the page was made from
  // (a type's, say) is read again, so the new page shows there with its type.
  const [seedTick, setSeedTick] = useState(0);
  // Page types: what the workspace set up (a type is its set of properties). Any member reads them; owners and admins change them.
  const pageTypes = usePageTypes(api, openVaultId);
  const [typeDialog, setTypeDialog] = useState<{
    type: PageType | null;
    name: string | null;
  } | null>(null);
  useEffect(() => setTypeDialog(null), [openVaultId]);
  // "New" › Database: the small window that names it and says which pages are its rows.
  const [dbDialog, setDbDialog] = useState(false);
  useEffect(() => setDbDialog(false), [openVaultId]);
  // Which pages count as a type follows its setup, so the counts are read again after a save or a delete.
  const typesKey = (pageTypes.types ?? [])
    .map((t) => `${t.key}:${t.updatedAt ?? ""}:${t.properties.length}`)
    .join("|");
  const scopedTypes = useScopedTypes(
    api,
    openVaultId,
    currentSpace ? spaceScope(currentSpace) : null,
    `${typesKey}#${seedTick}`,
  );
  // What a database page can be pointed at: the set-up types, then every type a page of this space already says.
  const databaseTypeNames = useMemo(
    () =>
      typeChoices(
        pageTypes.types,
        (scopedTypes ?? []).filter((t) => t.count > 0).map((t) => t.value),
      ),
    [pageTypes.types, scopedTypes],
  );
  // The Inbox's "To sort": this person's new pages with no type, read again when the pages or the types change.
  // Keyed on every page's id and path, so a rename or a move re-reads it too.
  const treeKey = useMemo(() => {
    let h = 2166136261;
    for (const n of open ? flattenNotes(open.tree) : []) {
      const s = `${n.docId}:${n.path}\n`;
      for (let i = 0; i < s.length; i++)
        h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    }
    return h >>> 0;
  }, [open]);
  const toSort = useToSort(
    api,
    open && open.vault.id === openVaultId ? openVaultId : null,
    currentSpace ? spaceScope(currentSpace) : null,
    `${treeKey}#${typesKey}#${seedTick}`,
  );
  const reloadToSort = toSort.reload;
  useEffect(() => {
    if (showReview) reloadToSort();
  }, [showReview, reloadToSort]);
  // A page's type is read off its text, which reaches the server's index about 2 s after it is
  // written (an agent's new page with a type, say), so a change to the pages is read once more a
  // moment later.
  useEffect(() => {
    const again = window.setTimeout(reloadToSort, 3500);
    return () => window.clearTimeout(again);
  }, [treeKey, reloadToSort]);
  // A type whose setup was just deleted: the next read of the counts decides where its open list goes.
  // No page left (pages only filed by their properties stopped counting): All notes. Pages still say it
  // in another case (`meeting` under a "Meeting" that is gone): the list as those pages spell it.
  const deletedType = useRef<{ vaultId: string; key: string } | null>(null);
  useEffect(() => {
    const gone = deletedType.current;
    if (!gone) return;
    // One read decides, whatever it says: a failed read or another workspace's counts drop it.
    deletedType.current = null;
    if (scopedTypes === null || gone.vaultId !== openVaultId) return;
    if (rawList?.kind !== "type" || typeKeyOf(rawList.value) !== gone.key)
      return;
    // The spelling already open wins while it still has a page; only then another case of it.
    const withPages = scopedTypes.filter(
      (t) => t.count > 0 && typeKeyOf(t.value) === gone.key,
    );
    const left =
      withPages.find((t) => t.value === rawList.value) ?? withPages[0];
    if (!left) chooseList({ kind: "all" });
    else if (left.value !== rawList.value)
      chooseList({ kind: "type", value: left.value });
    // Only a fresh read of the counts decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedTypes]);
  // A team space from the tree opens to its linked home.
  const teamHomeGroup =
    currentSpace?.kind === "team" && currentSpace.relation
      ? (currentSpace.groupId ?? null)
      : null;
  // Re-read each time Home is shown again, so a page made or edited meanwhile is on it.
  const [homeVisit, setHomeVisit] = useState(0);
  useEffect(() => {
    if (showHome) setHomeVisit((v) => v + 1);
  }, [showHome]);
  const teamHome = useTeamHome(
    api,
    openVaultId,
    teamHomeGroup,
    homeVisit + homeSignal,
  );
  const isTeamSpace = (groupId: string) =>
    !!spaces?.some((x) => x.groupId === groupId);
  // A company-only list (another team, My notes) reads as All notes inside a team or personal space.
  const spaceList = currentSpace ? listInSpace(currentSpace, rawList) : rawList;
  // A folder's list is the Mac app's only, and follows its folder by id: a rename keeps it open
  // under the new name, and a folder that is gone (or a browser tab) reads as All notes.
  const list: ListSelection | null = (() => {
    if (spaceList?.kind !== "folder") return spaceList;
    if (!macFolders) return { kind: "all" };
    if (!open) return spaceList;
    const found = flattenFolders(open.tree).find(
      (f) => f.id === spaceList.folderId,
    );
    return found
      ? { kind: "folder", folderId: found.id, path: found.path }
      : { kind: "all" };
  })();
  // A team list left over from the old Teams section opens as that team's space.
  const upgrade =
    spaces &&
    currentSpace &&
    sidebarData.teams !== null &&
    sidebarData.teamSpacesSettled
      ? upgradeTeamList(spaces, currentSpace, rawList)
      : null;
  useEffect(() => {
    if (!upgrade || !openVaultId) return;
    if (upgrade.spaceKey) {
      setSpacePick({ vaultId: openVaultId, key: upgrade.spaceKey });
      try {
        localStorage.setItem(
          `noam.web.space.${openVaultId}`,
          JSON.stringify(upgrade.spaceKey),
        );
      } catch {
        /* private window: the choice lasts this visit */
      }
    }
    // Not chooseList: this is a restore, not a pick, so a Table/Board view must not open wide over the page.
    setListSel({ vaultId: openVaultId, list: upgrade.list });
    try {
      if (upgrade.list)
        localStorage.setItem(
          `noam.web.list.${openVaultId}`,
          JSON.stringify(rememberedSelection(upgrade.list, userId)),
        );
      else localStorage.removeItem(`noam.web.list.${openVaultId}`);
    } catch {
      /* private window: the choice lasts this visit */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upgrade?.spaceKey, upgrade?.list?.kind, openVaultId]);
  const scoped = !!currentSpace && currentSpace.kind !== "company";
  // Saved filters: the person's own lists of pages, in every space.
  const savedFilters = useSavedFilters(api, openVaultId);
  const [filterDialog, setFilterDialog] = useState<{
    filter: SavedFilter | null;
  } | null>(null);
  useEffect(() => setFilterDialog(null), [openVaultId]);
  const openFilter =
    rawList?.kind === "filter"
      ? (savedFilters.filters?.find((f) => f.id === rawList.id) ?? null)
      : null;
  // A remembered filter that was deleted since falls back to All notes; a renamed one takes its new name.
  useEffect(() => {
    if (!openVaultId || !savedFilters.filters || rawList?.kind !== "filter")
      return;
    const next: ListSelection | null = !openFilter
      ? { kind: "all" }
      : openFilter.name !== rawList.name
        ? { kind: "filter", id: openFilter.id, name: openFilter.name }
        : null;
    if (!next) return;
    setListSel({ vaultId: openVaultId, list: next });
    try {
      localStorage.setItem(
        `noam.web.list.${openVaultId}`,
        JSON.stringify(rememberedSelection(next, userId)),
      );
    } catch {
      /* private window: the choice lasts this visit */
    }
  }, [openVaultId, userId, savedFilters.filters, rawList, openFilter]);
  const reviewFeed =
    currentSpace && open && review.feed.status === "ready"
      ? scopeFeed(review.feed, currentSpace, open.vault.id)
      : review.feed;
  const spaceReviewCount = inboxBadge(
    reviewFeed.status === "ready" ? reviewFeed.counts.total : null,
  );
  const [starBusy, setStarBusy] = useState(false);
  const { state: sharingState, reload: reloadSharing } = useNoteSharing(
    api,
    note?.docId ?? null,
  );
  const [shareOpen, setShareOpen] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setShareOpen(false), [note?.docId]);

  // ---- The note drawer (W5b, Option B) ------------------------------------
  const panelApi = useMemo(() => webPanelApi(api), [api]);
  const [drawer, dispatchDrawer] = useReducer(drawerReducer, null);
  // The open note's bound editor, for the Ask panel's Apply (see LiveNote).
  const editHandle = useRef<LiveEditHandle | null>(null);
  // A new page's starting frontmatter, typed into its editor once it is bound and still empty.
  const pendingSeed = useRef<{
    docId: string;
    text: string;
    until: number;
  } | null>(null);
  useEffect(() => {
    const timer = window.setInterval(() => {
      const seed = pendingSeed.current;
      if (!seed) return;
      if (Date.now() > seed.until) {
        pendingSeed.current = null;
        return;
      }
      const h = editHandle.current;
      if (!h || h.docId !== seed.docId || !h.editable()) return;
      pendingSeed.current = null;
      if (h.text() === "") {
        h.apply([{ index: 0, deleteLength: 0, insert: seed.text }]);
        // The server indexes a page about two seconds after its last edit.
        window.setTimeout(() => setSeedTick((n) => n + 1), 3500);
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, []);
  // How the open note stays accurate: the byline badge and the shield's setup window.
  const verification = useNoteVerification(
    api,
    !isPage && note ? note.docId : null,
  );
  const [verifyOpen, setVerifyOpen] = useState(false);
  const verifyDocId = note?.docId ?? null;
  useEffect(() => setVerifyOpen(false), [verifyDocId]);

  // ---- The knowledge base page (picked mockups, docs/design/kb-page/) -------
  const [kbListTick, setKbListTick] = useState(0);
  const knowledgeBases = useKnowledgeBases(api, orgId, kbListTick);
  const spaceKb =
    knowledgeBases && openVaultId
      ? kbForSpace(knowledgeBases, openVaultId, currentSpace)
      : null;
  const [kbTick, setKbTick] = useState(0);
  useEffect(() => setKbTick((n) => n + 1), [open?.tree]);
  // Every opened page is asked once: inside a knowledge base it gets the switch and the steps, and a
  // reader's page (not in their tree at all) is drawn from its published text.
  const { load: kbLoad, reload: reloadKbState } = useNoteKb(
    api,
    !isPage ? wantedDocId : null,
  );
  const kbNote = kbLoad.status === "ready" ? kbLoad.value : null;
  // The verified lock (picked option A, docs/design/verified-lock/): a verified page opens
  // read-only; "Edit page" unlocks it for this person until Done or another page.
  const [unlockedDoc, setUnlockedDoc] = useState<{
    docId: string;
    text: string | null;
  } | null>(null);
  const verificationView =
    verification.state.status === "ready" ? verification.state.view : null;
  const lockUi = verifiedLockUi(
    !kbNote && verifyDocId ? verificationView : null,
    !!verifyDocId && unlockedDoc?.docId === verifyDocId,
  );
  const reloadVerification = verification.reload;
  // The unlock belongs to the page it was given on: another page (or coming back) asks again.
  useEffect(() => setUnlockedDoc(null), [verifyDocId]);
  // The server sends a verified page back to review on its first real change (about a second
  // after it lands): once the unlocked editor's text moves, re-read so the byline says so.
  useEffect(() => {
    if (
      !unlockedDoc ||
      unlockedDoc.docId !== verifyDocId ||
      !verificationView?.locked
    )
      return;
    let timer: number | undefined;
    const poll = window.setInterval(() => {
      const h = editHandle.current;
      if (
        !h ||
        h.docId !== unlockedDoc.docId ||
        unlockedDoc.text === null ||
        h.text() === unlockedDoc.text
      )
        return;
      window.clearInterval(poll);
      timer = window.setTimeout(() => reloadVerification(), 2500);
    }, 500);
    return () => {
      window.clearInterval(poll);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [unlockedDoc, verifyDocId, verificationView?.locked, reloadVerification]);
  // The sidebar's KNOWLEDGE BASE is the picked space's. Someone outside that team (a reader of
  // another team's knowledge base) gets the one the open page sits in, kept while they move
  // between its pages and dropped when they open a page outside every knowledge base.
  const pageKbFolder = kbNote?.knowledgeBase?.folderId ?? null;
  const [stickyKbFolder, setStickyKbFolder] = useState<string | null>(null);
  // Another space is another knowledge base: the one followed so far is let go on a switch,
  // unless the open page sits in one (a space that settles late keeps the open page's).
  const spaceKeyNow = currentSpace?.key ?? null;
  const lastSpaceKey = useRef(spaceKeyNow);
  useEffect(() => {
    const switched = lastSpaceKey.current !== spaceKeyNow;
    lastSpaceKey.current = spaceKeyNow;
    if (pageKbFolder) setStickyKbFolder(pageKbFolder);
    else if (kbLoad.status === "none" || switched) setStickyKbFolder(null);
  }, [pageKbFolder, kbLoad.status, spaceKeyNow]);
  // My notes has no knowledge base: its address (a bookmark, Back, a shared link) goes Home.
  const kbInPersonal = showKb && currentSpace?.kind === "personal";
  const kbHomeVault = decision?.action === "kb" ? decision.vault : null;
  useEffect(() => {
    if (kbInPersonal && kbHomeVault)
      navigate(vaultHref(vaultKey(kbHomeVault)), true);
  }, [kbInPersonal, kbHomeVault, navigate]);
  const sidebarKb =
    spaceKb ??
    (stickyKbFolder
      ? ((knowledgeBases ?? []).find((r) => r.folderId === stickyKbFolder) ??
        null)
      : null);
  const { tree: kbTree, settled: kbTreeSettled } = useKbTreeState(
    api,
    sidebarKb,
    String(kbTick),
  );
  // The knowledge base list's rows (and the front page's cards) come from the knowledge base's own
  // read, which answers a published-only reader with published pages; an icon just picked shows at once.
  const [iconEdits, setIconEdits] = useState<
    Record<string, NoteListIcon | null>
  >({});
  // They only bridge the moment before a list is read again: another list starts from the server's rows.
  const iconEditsFor = `${spaceKeyNow ?? ""}|${JSON.stringify(list ?? null)}|${listSignal}`;
  useEffect(() => setIconEdits({}), [iconEditsFor]);
  // The knowledge base is read again after every save. Once that read shows the picked icon, the
  // knowledge base list's own rows carry it and the bridge goes. A read that is still behind (the
  // page is open in an editor and not indexed yet) keeps it, and so does any other list, whose rows
  // are not read again by a save.
  const kbListDrawn = list?.kind === "kb";
  useEffect(() => {
    if (!kbTree || !kbListDrawn) return;
    setIconEdits((m) => settledIconEdits(m, kbTree.pages));
  }, [kbTree, kbListDrawn]);
  const kbListSource = useMemo<ListSource>(() => {
    if (kbTree) return { status: "ready", items: kbListItems(kbTree) };
    if (knowledgeBases === null || (sidebarKb && !kbTreeSettled))
      return { status: "loading" };
    return sidebarKb
      ? { status: "error", message: "Couldn't load the knowledge base." }
      : { status: "ready", items: [] };
  }, [kbTree, knowledgeBases, sidebarKb, kbTreeSettled]);
  const [kbSetupBusy, setKbSetupBusy] = useState(false);
  // "See all" on a section's card: the list scrolls to that section once.
  const [kbJump, setKbJump] = useState<{ groupKey: string; n: number } | null>(
    null,
  );
  const kbJumpN = useRef(0);
  // The icon picker: opened from a row's "Change icon" or the icon beside a page's title.
  const [iconPick, setIconPick] = useState<{
    docId: string;
    label: string;
    at: { x: number; y: number };
    current: ShownIcon;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [kbPick, setKbPick] = useState<{ docId: string; side: KbSide } | null>(
    null,
  );
  const kbSide: KbSide = kbNote
    ? sideFor(
        kbNote,
        kbPick && kbPick.docId === wantedDocId ? kbPick.side : null,
      )
    : "draft";
  // One object per answer, so the editor redraws its marks only when they change.
  const kbMarks = useMemo(() => (kbNote ? markSpecs(kbNote) : null), [kbNote]);
  useKbChangesRefresh(kbLoad, kbSide, editHandle, reloadKbState);
  const [kbPublishedOutline, setKbPublishedOutline] =
    useState<OutlineSource | null>(null);
  const editorOutline = useEditorOutlineSource();
  const [kbChangesOpen, setKbChangesOpen] = useState(false);
  useEffect(() => setKbChangesOpen(false), [wantedDocId]);
  const kbRow = kbNote?.knowledgeBase
    ? ((knowledgeBases ?? []).find(
        (r) => r.folderId === kbNote.knowledgeBase!.folderId,
      ) ?? null)
    : null;
  const reloadKb = () => {
    reloadKbState();
    setKbTick((n) => n + 1);
  };
  // Opening the window always re-reads, so it never shows a verdict another person has since
  // changed. `refresh` marks the read pending in the same update that opens the window, so its
  // first render is "Loading…" and the draft is built from the fresh answer, never the cached one.
  const refreshVerification = verification.refresh;
  const openVerify = useCallback(() => {
    refreshVerification();
    setVerifyOpen(true);
  }, [refreshVerification]);
  // ---- Inline comments (picked option B: the rail's Comments panel) --------
  const comments = useNoteComments(api, !isPage && note ? note.docId : null);
  const commentThreads =
    comments.load?.status === "ready" ? comments.load.data.threads : null;
  const [commentActive, setCommentActive] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState<CommentAnchor | null>(null);
  const [commentTab, setCommentTab] = useState<ThreadTab>("open");
  const [placements, setPlacements] = useState<ReadonlyMap<string, Placement>>(
    () => new Map(),
  );
  useEffect(() => {
    setCommentActive(null);
    setCommentDraft(null);
    setCommentTab("open");
    setPlacements(new Map());
  }, [verifyDocId]);
  // The vault channel says this note's threads changed (someone else, or an agent over MCP).
  const commentsDocRef = useRef<string | null>(null);
  commentsDocRef.current = verifyDocId;
  const reloadComments = useRef(comments.reload);
  reloadComments.current = comments.reload;
  // Who "@" can name: the vault's members, read the first time the panel opens.
  const [mentionPeople, setMentionPeople] = useState<{
    orgId: string;
    people: MentionCandidate[];
  } | null>(null);
  const [role, setRole] = useState<{
    orgId: string;
    role: string | null;
  } | null>(null);
  const vaultForPanels = open
    ? { id: open.vault.id, organizationId: open.vault.organizationId }
    : null;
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
    void bindWebPanelStore({
      panelApi,
      origin: webHost.publicOrigin(),
      session,
      vault: vaultForPanels,
    }).then(
      (r) =>
        !cancelled &&
        setRole({ orgId: vaultForPanels.organizationId, role: r.role }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    panelApi,
    session,
    vaultForPanels?.id,
    vaultForPanels?.organizationId,
    panelsWanted,
  ]);
  const panelsReady = role !== null && role.orgId === orgId;
  const canManage = panelsReady && canManageVault(role.role);

  // Who's online in this vault (People), and which note this tab is on.
  const [presence, setPresence] = useState<WebVaultPresence | null>(null);
  useEffect(() => {
    if (!open) return;
    // A comments frame sent while the channel was down is never replayed, so
    // every return to `synced` after the first re-reads the open note's.
    let syncedOnce = false;
    const p = startWebVaultPresence({
      api,
      vaultId: open.vault.id,
      selfUserId: userId,
      name: session.user.name || session.user.email,
      color: presenceUser(userId, session.user.name).color,
      onPeers: (peers) => setWebPresence(peers),
      onComments: (docId) => {
        if (docId === commentsDocRef.current) reloadComments.current();
      },
      onStatus: (status) => {
        if (status !== "synced") return;
        if (syncedOnce && commentsDocRef.current) reloadComments.current();
        syncedOnce = true;
      },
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
    setWebPanelNote(
      note ? { docId: note.docId, path: note.path, title: note.label } : null,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.docId, note?.path, note?.label]);
  // History describes the open note: with none left, it closes. Access, People
  // and the footer (Sign out) stay reachable without a note.
  useEffect(() => {
    if (!noteDocId && drawer && drawerTabNeedsNote(drawer))
      dispatchDrawer({ type: "close" });
  }, [noteDocId, drawer]);
  const accessEntries = useMemo(
    () => (open ? webTreeAccessEntries(open.tree) : []),
    [open],
  );
  // Closing the panel ends the draft and lets go of the open card.
  const commentsOpen = drawer === "comments";
  useEffect(() => {
    if (commentsOpen) return;
    setCommentDraft(null);
    setCommentActive(null);
  }, [commentsOpen]);
  useEffect(() => {
    if (!commentsOpen || !orgId || mentionPeople?.orgId === orgId) return;
    let cancelled = false;
    api.listMembers(orgId).then(
      (ms) =>
        !cancelled &&
        setMentionPeople({
          orgId,
          people: ms
            .filter((m) => m.userId !== userId && m.user?.name)
            .map((m) => ({ userId: m.userId, name: m.user!.name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        }),
      () => !cancelled && setMentionPeople({ orgId, people: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, commentsOpen, orgId, userId, mentionPeople?.orgId]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as Element | null;
      const inEditor = !!target?.closest?.(".cm-editor");
      if (
        escClosesDrawer({
          key: e.key,
          defaultPrevented: e.defaultPrevented,
          inEditor,
          drawerOpen: true,
        })
      ) {
        dispatchDrawer({ type: "close" });
        document
          .querySelector<HTMLButtonElement>(`[data-drawer-toggle="${drawer}"]`)
          ?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);
  const versionPreview = useStore((s) => s.versionPreview);
  const pageWidth = usePageWidth();
  const noteVersions = useStore((s) => s.noteVersions);
  const preview = versionPreview
    ? {
        content: versionPreview.content,
        label:
          versionPreview.label ??
          `Viewing version from ${agoFromIso(noteVersions?.find((v) => v.id === versionPreview.versionId)?.createdAt ?? null, Date.now())} — read-only`,
      }
    : null;

  // A note that isn't in this vault's tree (a stale last note, a removed one):
  // re-read the tree once first, since a teammate may have created it after
  // this tree loaded (Home's feed lists it); only if it is still missing,
  // land on the vault's Home instead.
  const refreshedFor = useRef<string | null>(null);
  const kbAnswer =
    kbLoad.status === "ready" ? kbLoad.value.access : kbLoad.status;
  useEffect(() => {
    if (!open || open.vault.id !== openVaultId) return;
    if (!wantedDocId || note) return;
    // A reader's knowledge base page is never in their tree: it is drawn from its published text.
    // Wait for that answer, and stay when it says the page is there for them.
    if (kbAnswer === "loading" || kbAnswer === "published") return;
    const home = vaultHref(vaultKey(open.vault));
    if (refreshedFor.current !== wantedDocId) {
      refreshedFor.current = wantedDocId;
      const here = webHost.readLocation().pathname;
      // A failure only redirects if the user is still on that note's URL.
      reloadTree(open.vault).catch(() => {
        if (webHost.readLocation().pathname === here) navigate(home, true);
      });
      return;
    }
    // Forget it, so a later click on the same note (shared since) re-reads again.
    refreshedFor.current = null;
    navigate(home, true);
    // reloadTree is a fresh closure each render; the inputs above decide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openVaultId, wantedDocId, note, navigate, kbAnswer]);

  // The inbox URL names the vault the way links do (its slug when known).
  useEffect(() => {
    if (!open || !showReview || open.vault.id !== openVaultId) return;
    const canonical = reviewHref(vaultKey(open.vault));
    if (webHost.readLocation().pathname !== canonical)
      navigate(canonical, true);
  }, [open, showReview, openVaultId, navigate]);

  // Settings' URL names its vault and tab the way links do.
  const settingsTab =
    decision?.action === "settings" ? decision.tab : "general";
  const settingsGroupId =
    decision?.action === "settings" ? decision.groupId : null;
  useEffect(() => {
    if (!open || !showSettings || open.vault.id !== openVaultId) return;
    const canonical = settingsHref(
      vaultKey(open.vault),
      settingsTab,
      settingsGroupId,
    );
    if (webHost.readLocation().pathname !== canonical)
      navigate(canonical, true);
  }, [open, showSettings, settingsTab, settingsGroupId, openVaultId, navigate]);
  // Vault settings are for owners and admins; anyone else on `/settings` gets their own.
  const notAdmin =
    myRole !== null &&
    myRole.orgId === orgId &&
    myRole.role !== "unknown" &&
    !isAdminRole(myRole.role);
  useEffect(() => {
    if (
      !open ||
      !showSettings ||
      isPersonalSettingsTab(settingsTab) ||
      !notAdmin
    )
      return;
    navigate(settingsHref(vaultKey(open.vault), "me"), true);
  }, [open, showSettings, settingsTab, notAdmin, navigate]);

  // Home's URL names its vault too: `/` becomes `/v/<slug>`.
  useEffect(() => {
    if (!open || !showHome || open.vault.id !== openVaultId) return;
    const canonical = homeHref(vaultKey(open.vault), homePage);
    if (webHost.readLocation().pathname !== canonical)
      navigate(canonical, true);
  }, [open, showHome, homePage, openVaultId, navigate]);

  // Remember where this person is, so `/` brings them back here next time.
  useEffect(() => {
    if (open && note)
      writeLastLocation(browserStorage(), userId, {
        vaultId: open.vault.id,
        docId: note.docId,
      });
  }, [open, note, userId]);

  // The URL always names the open note, the way links to it do (the vault's
  // slug when known): `/` and `/v/<id>/…` are replaced by the canonical form.
  useEffect(() => {
    if (!open || !note) return;
    const canonical = noteHref(vaultKey(open.vault), note.docId);
    if (webHost.readLocation().pathname !== canonical)
      navigate(canonical, true);
  }, [open, note, route, navigate]);

  const user = {
    name: savedName ?? session.user.name,
    email: session.user.email,
  };

  // ---- The sidebar sheet (phone width), Search, New note, Properties ------
  const [sheetOpen, setSheetOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [propsMode, setPropsMode] = useState<PropertiesMode>(() =>
    readPropertiesMode(),
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The editor binds Mod-k to "insert link" and marks the key handled; opensSearch skips a
      // handled press, so the URL typed next lands in the link, not in the search box.
      if (!opensSearch(e)) return;
      e.preventDefault();
      setSheetOpen(false);
      setSearchOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  // The slim icon bar (sidebarRail.ts): one device-local choice, flipped by the button at the top
  // of the sidebar or Ctrl/⌘ + \. Never at phone width (the sidebar is a sheet there) and never
  // on an Automation's review page (its sidebar is that Automation's requests).
  const railCollapsed = useSidebarRail();
  const railPhone = useRailPhone();
  const rail = railApplies({
    collapsed: railCollapsed,
    phone: railPhone,
    factory: showFactory,
  });
  const railTips = useRailTips(rail);
  // The Collapse and Expand buttons replace each other: focus follows to the one that is left.
  const railRefocus = useRef(false);
  const toggleRail = useCallback((collapsed: boolean) => {
    if (
      document.activeElement instanceof Element &&
      document.activeElement.closest(".web-rail-toggle")
    )
      railRefocus.current = true;
    setSidebarRail(collapsed);
  }, []);
  useEffect(() => {
    if (!railRefocus.current) return;
    railRefocus.current = false;
    document
      .querySelector<HTMLElement>(".web-sidebar .web-rail-toggle")
      ?.focus();
  }, [rail]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isRailShortcut(e) || e.defaultPrevented) return;
      // Nothing to fold on an Automation's page or at phone width, so the saved choice is left alone.
      if (showFactory || window.matchMedia?.(RAIL_PHONE_QUERY).matches) return;
      e.preventDefault();
      if (e.repeat) return;
      toggleRail(!getSidebarRail());
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [showFactory, toggleRail]);
  useEffect(() => {
    if (!sheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setSheetOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheetOpen]);
  // What a page's type says holds pages: those properties are relationships (the Properties panel draws them).
  const pageTypeDefs = pageTypes.types;
  const relationKeysFor = useCallback(
    (type: string | null) => typeRelationKeys(pageTypeDefs, type),
    [pageTypeDefs],
  );
  const toggleTool = (tab: DrawerTab) =>
    dispatchDrawer({ type: "toggle", tab });
  const openTool = (tab: DrawerTab) => {
    if (drawer !== tab) dispatchDrawer({ type: "toggle", tab });
  };

  // ---- Ask: the rail panel and the floating "Ask about this page" card -----
  // One status read per org and one conversation per (vault, page), shared by
  // both, so the card's "Open in panel" continues the same thread.
  // Ask on this Mac: with Claude Code or Codex chosen (and allowed), the CLI on this Mac answers, and the
  // surfaces read it as set up whatever the server's Ask says (localAskModel.ts).
  const localRoute = useLocalAskRoute(api, orgId, localAsk);
  const localAgent = localRoute.kind === "local" ? localRoute.agent : null;
  const notePath = note?.path ?? "";
  const notePathRef = useRef(notePath);
  notePathRef.current = notePath;
  // Set once the Published side is known (below): the text a local CLI reads there.
  const publishedShownRef = useRef<{
    docId: string;
    path: string;
    text: string;
  } | null>(null);
  const localRunner = useMemo<LocalAskRunner | null>(
    () =>
      localAsk && localAgent
        ? {
            agent: localAgent,
            backend: localAsk.backend(localAgent),
            openNote: () => {
              // The Published side of a knowledge base page has no editor: the CLI reads what is shown.
              const shown = publishedShownRef.current;
              if (shown)
                return {
                  docId: shown.docId,
                  path: shown.path,
                  text: shown.text,
                  answerOnly: true,
                };
              const h = editHandle.current;
              return h
                ? { docId: h.docId, path: notePathRef.current, text: h.text() }
                : null;
            },
            recheck: () =>
              orgId
                ? ownToolsAllowedNow(api, orgId).then((ok) => {
                    if (ok === false) refreshLocalAskFacts();
                    return ok;
                  })
                : Promise.resolve(false),
          }
        : null,
    [localAsk, localAgent, api, orgId],
  );
  const asks = useAskThreads(api, localRunner);
  const serverAskStatus = useAskStatus(
    api,
    orgId,
    (!!note || drawer === "ask") && localRoute.kind === "company",
  );
  const askStatus: AskStatusLoad | null =
    localRoute.kind === "local" && orgId
      ? { orgId, value: localAskStatus(localRoute.agent) }
      : localRoute.kind === "pending"
        ? null
        : serverAskStatus;
  // A read is a look at the live text: the Published side of a knowledge base page is not one.
  // A page inside a knowledge base waits for its answer before the editor mounts: an editor
  // lands on Published, so mounting the draft first would flash it and open a sync for nothing.
  // Until the workspace's knowledge bases are known (a cold start), every page waits for its one
  // answer; after that only pages inside one do.
  const kbHoldEditor =
    kbLoad.status === "loading" &&
    !!note &&
    (knowledgeBases === null ||
      (!!openVaultId &&
        inKnowledgeBasePath(knowledgeBases, openVaultId, note.path)));
  const onPublishedSide =
    !!kbNote?.published &&
    (kbNote.access === "published" || kbSide === "published");
  const noteReads = useNoteReads(
    api,
    !isPage && note && !onPublishedSide && !kbHoldEditor ? note.docId : null,
  );
  usePublishedView(api, !isPage && note && onPublishedSide ? note.docId : null);
  const showPageAsk = pageAskVisible({ hasNote: !!note, isPage, drawer });
  const [askCardOpen, setAskCardOpen] = useState(false);
  // The Personalize window (Your helper, option A), opened from the card's mascot.
  const [helperWindowOpen, setHelperWindowOpen] = useState(false);
  // Ask on a selection (picked B2): the in-page box, or (below 700 px) the
  // card's bottom sheet with the selection pinned. Closing the card unpins it.
  const [pinnedQuote, setPinnedQuote] = useState<string | null>(null);
  useEffect(() => {
    if (!askCardOpen) setPinnedQuote(null);
  }, [askCardOpen]);
  const [selAsk, setSelAsk] = useState<SelectionAskSession | null>(null);
  const selAskRef = useRef(selAsk);
  selAskRef.current = selAsk;
  const askStatusRef = useRef(askStatus);
  askStatusRef.current = askStatus;
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
  const selectionAsk = useMemo<LiveSelectionAsk>(
    () => ({
      offered: () =>
        selectionAskOffered({
          status: askStatusRef.current?.value ?? null,
          text: "selection",
          ranges: 1,
        }),
      onOpen: (o) => {
        if (o.kind === "inline") {
          setSelAsk(o.session);
          return;
        }
        // The sheet is the floating card, which hides while the rail's Ask is open.
        if (drawerRef.current === "ask") dispatchDrawer({ type: "close" });
        setAskCardOpen(true);
        setPinnedQuote(o.quote);
      },
    }),
    [],
  );
  useEffect(() => {
    setAskCardOpen(false);
    selAskRef.current?.close();
    setSelAsk(null);
  }, [noteDocId]);
  useEffect(() => {
    if (!showPageAsk) setAskCardOpen(false);
  }, [showPageAsk]);
  // Ctrl/⌘ J on a note page, from anywhere (the editor and the card's own box
  // included: neither gives the chord a meaning), toggles the card; with the
  // rail's Ask open it moves focus to the panel's box instead. A dialog that
  // owns the keyboard (Search, Share, Verification…) keeps it.
  const pageAskOn = !!note && !isPage;
  useEffect(() => {
    if (!pageAskOn) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isAskShortcut(e) || e.defaultPrevented) return;
      const target = e.target as Element | null;
      const dialog = target?.closest?.('[role="dialog"], [aria-modal="true"]');
      if (dialog && !dialog.classList.contains("web-page-ask-card")) return;
      // The Personalize window is modal, wherever focus has wandered.
      if (document.querySelector(".web-helper-window")) return;
      e.preventDefault();
      if (drawer === "ask") {
        document
          .querySelector<HTMLTextAreaElement>(".web-drawer .web-ask-input")
          ?.focus();
        return;
      }
      setAskCardOpen((o) => !o);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pageAskOn, drawer]);

  const message = (text: string, onJoin?: (code: string) => Promise<void>) => (
    <WorkspaceMessage
      text={text}
      user={user}
      onSignOut={onSignOut}
      onJoin={onJoin}
    />
  );
  // A join code from the no-vault screen: join, re-read the vault list, and
  // open the joined vault in place (no page load). A refusal throws to the form.
  const joinWithCode = async (code: string) => {
    const joined = await api.joinVault(code);
    const fresh = await loadVaults(api);
    const href = joinedVaultHref(fresh, joined.organizationId);
    if (!href)
      throw new Error(
        `You joined ${joined.name ?? "the workspace"}, but it isn't available yet. Try again in a moment.`,
      );
    setVaults(fresh);
    navigate(href);
  };
  if (vaultsError)
    return message(`Couldn't load your workspaces: ${vaultsError}`);
  if (landing.status === "loading")
    return <div className="booting">Loading…</div>;
  if (landing.status === "no-vaults") {
    return message(
      "You're not a member of any workspace yet. Ask a teammate to invite you.",
      joinWithCode,
    );
  }
  if (landing.status === "not-found")
    return message("That workspace isn't one of yours.");
  if (landing.status === "error")
    return message(`Couldn't load this workspace: ${landing.message}`);

  const { vault, tree } = landing;
  const notes = flattenNotes(tree);
  const macFolderRefs = macFolders ? flattenFolders(tree) : [];
  // Links on a knowledge base page also reach its published pages a reader cannot list.
  const kbLinkNotes = linkableNotes(notes, kbTree);
  // Index pages and folder companions resolve (links, URLs) but are not counted or listed.
  const shownNotes = notes.filter((n) => !n.hidden);
  // A knowledge base page a reader may only read published is in nobody's tree but theirs to open.
  const kbOnly =
    !note && !isPage && kbNote && kbNote.access === "published" && wantedDocId
      ? kbNote
      : null;
  const topNote =
    note ??
    (kbOnly && wantedDocId
      ? {
          docId: wantedDocId,
          path: kbOnly.relPath,
          label: noteLabel(kbOnly.relPath),
        }
      : null);
  const kbShowsPublished =
    !!kbNote &&
    !!kbNote.published &&
    (kbOnly !== null || kbSide === "published");
  publishedShownRef.current =
    kbShowsPublished && kbNote?.published && topNote
      ? {
          docId: topNote.docId,
          path: topNote.path,
          text: kbNote.published.content,
        }
      : null;
  const openNote = (docId: string) => {
    setSheetOpen(false);
    setListUp(false);
    navigate(noteHref(vaultKey(vault), docId));
  };
  // Picking a list: review and settings have no list column, so go where the chosen list shows.
  const pickList = (next: ListSelection | null) => {
    setSheetOpen(false);
    if (next) setInboxKept(false);
    chooseList(next);
    if (next && (showReview || showKb || showSettings || showSpaceSettings)) {
      keepListUp.current = true;
      navigate(vaultHref(vaultKey(vault)));
    }
  };
  const toggleStar = async (docId: string) => {
    if (!orgId || starBusy) return;
    setStarBusy(true);
    try {
      // Read fresh and apply only this one change, so another tab's is kept.
      const fresh = await api.getSidebarPrefs(orgId);
      const plan = planStar(
        fresh,
        docId,
        !isStarred(sidebarPrefs, docId),
        DRAWN_SECTIONS,
      );
      if (plan && "error" in plan) toast(plan.error, "error");
      const saved =
        plan && "prefs" in plan
          ? await api.putSidebarPrefs(orgId, plan.prefs)
          : fresh;
      setPrefsOverride({ orgId, prefs: saved });
    } catch (e) {
      toast(
        `Couldn't change the star: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setStarBusy(false);
    }
  };
  // One action of the list's right-click menu. Each is a route this person's session already
  // has; a refusal is said in plain words and nothing changes.
  const onRowAction = (action: RowAction) => {
    const target = rowMenu?.target;
    setRowMenu(null);
    if (!target) return;
    const href = noteHref(vaultKey(vault), target.docId);
    if (action === "open-tab") {
      webHost.openPathInNew(href);
    } else if (action === "related") {
      // The page with its Properties panel open: its relationships are there.
      openNote(target.docId);
      openTool("properties");
    } else if (action === "star") {
      void toggleStar(target.docId);
    } else if (action === "copy-link") {
      void navigator.clipboard
        .writeText(pageLink(webHost.publicOrigin(), href))
        .then(() => toast("Link copied"))
        .catch(() =>
          toast(
            "Couldn't copy the link. Copy it from the address bar instead.",
            "error",
          ),
        );
    } else if (action === "duplicate") {
      if (rowBusy) return;
      setRowBusy(true);
      void (async () => {
        try {
          let copy;
          try {
            copy = await api.duplicateNote(target.docId);
          } catch (e) {
            toast(duplicateError(e), "error");
            return;
          }
          // The copy is made. A failed tree read must not read as a failed
          // duplicate, or a retry makes a second copy.
          toast(`Duplicated as "${noteLabel(copy.relPath)}"`);
          try {
            await reloadTree(vault);
          } catch {
            return; // the next read of the tree shows it
          }
          openNote(copy.docId);
        } finally {
          setRowBusy(false);
        }
      })();
    } else if (action === "icon") {
      setIconPick({
        docId: target.docId,
        label: target.label,
        at: rowMenu?.at ?? { x: 200, y: 200 },
        current: shownIcon(
          iconEdits[target.docId] !== undefined
            ? iconEdits[target.docId]
            : target.icon,
          target.type,
        ),
        busy: false,
        error: null,
      });
    } else {
      setRowDialog({ kind: action, target });
    }
  };
  // One click in the icon picker: saved through the server (it writes the page's own properties,
  // so the open editor, teammates and agents all see it), then drawn at once on the rows.
  const saveIcon = (choice: { icon: string; color: IconColor } | null) => {
    const pick = iconPick;
    if (!pick || pick.busy) return;
    setIconPick({ ...pick, busy: true, error: null });
    api
      .setNoteIcon(
        pick.docId,
        choice ? choice.icon : null,
        choice ? choice.color : null,
        {
          editVerified: editVerifiedFor(pick.docId, unlockedDoc?.docId),
        },
      )
      .then(
        () => {
          const icon: NoteListIcon | null = choice
            ? { kind: "lucide", id: choice.icon, color: choice.color }
            : null;
          setIconEdits((m) => ({ ...m, [pick.docId]: icon }));
          // The knowledge base's cards and rows are read again, so they show what was saved.
          setKbTick((n) => n + 1);
          setIconPick((cur) =>
            cur && cur.docId === pick.docId
              ? choice
                ? {
                    ...cur,
                    busy: false,
                    current: {
                      id: choice.icon,
                      color: choice.color,
                      own: true,
                    },
                  }
                : null
              : cur,
          );
        },
        (e) =>
          setIconPick((cur) =>
            cur && cur.docId === pick.docId
              ? {
                  ...cur,
                  busy: false,
                  error: iconSaveError(
                    e,
                    pick.docId === verifyDocId ? "open" : "elsewhere",
                  ),
                }
              : cur,
          ),
      );
  };
  // The Knowledge base row: the front page of the picked space's knowledge base. Its list is
  // picked along with it, so the first page opened from the front page has the list beside it.
  const openKb = () => {
    setSheetOpen(false);
    // A space with no knowledge base yet has no list to pick: only its front page (the setup) opens.
    if (spaceKb) chooseList({ kind: "kb" });
    // Read it again: an edit since the last visit changes a page's preview and whether it is verified.
    setKbTick((n) => n + 1);
    setListUp(false);
    navigate(kbHref(vaultKey(vault)));
  };
  const openKbPage = (docId: string) => {
    chooseList({ kind: "kb" });
    openNote(docId);
  };
  const seeAllKb = (section: KbSection) => {
    chooseList({ kind: "kb" });
    kbJumpN.current += 1;
    setKbJump({ groupKey: section.key, n: kbJumpN.current });
    // A phone shows the list first (the section's pages); a wide window shows it beside the section's newest page.
    keepListUp.current = true;
    navigate(
      section.firstDocId
        ? noteHref(vaultKey(vault), section.firstDocId)
        : vaultHref(vaultKey(vault)),
    );
  };
  const setUpKb = async () => {
    if (kbSetupBusy || !currentSpace || currentSpace.kind === "personal")
      return;
    setKbSetupBusy(true);
    try {
      await api.setupKnowledgeBase(
        vault.id,
        currentSpace.kind === "team" ? (currentSpace.groupId ?? null) : null,
      );
      setKbListTick((n) => n + 1);
      await reloadTree(vault);
    } catch (e) {
      toast(
        `Couldn't set up the knowledge base: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setKbSetupBusy(false);
    }
  };
  const kbSpaceKind: "company" | "team" =
    currentSpace?.kind === "team" ? "team" : "company";
  const kbHomeState: KbHomeState =
    knowledgeBases === null || !currentSpace
      ? { status: "loading" }
      : !spaceKb
        ? { status: "none" }
        : kbTree && kbTree.knowledgeBase.folderId === spaceKb.folderId
          ? { status: "ready", tree: kbTree }
          : kbTreeSettled
            ? { status: "none" }
            : { status: "loading" };
  const kbNewPage = spaceKb?.writes
    ? () => void newPageWith(spaceKb.path, {})
    : null;
  // Sections are the folders right under the knowledge base: the people who manage it add, rename
  // and delete them on its front page. Ordinary folder writes, so every refusal is the server's.
  const kbSectionActions: SectionActions | null = spaceKb?.canManage
    ? {
        add: async (name) => {
          await api.createFolder({
            vaultId: spaceKb.vaultId,
            name,
            path: sectionPath(spaceKb.path, name),
            parentId: spaceKb.folderId,
          });
          await reloadTree(vault);
          setKbTick((n) => n + 1);
        },
        rename: async (folderId, name) => {
          await api.updateFolder(folderId, { name });
          await reloadTree(vault);
          setKbTick((n) => n + 1);
        },
        remove: async (folderId) => {
          await api.deleteEmptyFolder(folderId);
          await reloadTree(vault);
          setKbTick((n) => n + 1);
        },
      }
    : null;
  // After a rename, a move or a delete: read the tree again (the list follows it).
  const afterRowChange = async (
    message: string | null,
    deletedDocId: string | null = null,
  ) => {
    setRowDialog(null);
    if (deletedDocId && note?.docId === deletedDocId)
      navigate(vaultHref(vaultKey(vault)));
    if (message) toast(message);
    try {
      await reloadTree(vault);
    } catch {
      /* the change is saved; the next read of the tree shows it */
    }
  };
  const myNotesCount = mySpace
    ? shownNotes.filter((n) => inSpace(n.path, mySpace.path)).length
    : null;
  const openMyNotes = async () => {
    if (spaceBusy) return;
    setSpaceBusy(true);
    try {
      const sp = mySpace ?? (await ensureSpace(vault.id));
      pickList({ kind: "mine", folderId: sp.folderId });
    } catch (e) {
      toast(
        `Couldn't open My notes: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setSpaceBusy(false);
    }
  };
  // Picking a space scopes the sidebar to it; a team or My notes opens its All notes beside the page (A2).
  const pickSpace = (sp: Space) => {
    setSheetOpen(false);
    setSpacePick({ vaultId: vault.id, key: sp.key });
    try {
      localStorage.setItem(
        `noam.web.space.${vault.id}`,
        JSON.stringify(sp.key),
      );
    } catch {
      /* private window: the choice lasts this visit */
    }
    if (sp.kind === "team" && sp.relation) {
      // A team from the tree opens to its linked home (picked option A), not a list.
      chooseList(null);
      navigate(vaultHref(vaultKey(vault)));
    } else if (sp.kind !== "company") pickList({ kind: "all" });
  };
  const pickTeam = (groupId: string) => {
    const sp = groupId
      ? (spaces ?? []).find((x) => x.groupId === groupId)
      : (spaces ?? []).find((x) => x.kind === "company");
    if (sp) pickSpace(sp);
  };
  const factoryOutputLabel = (() => {
    const id =
      factoryData.factory.status === "ready"
        ? factoryData.factory.value.outputFolderId
        : null;
    const path = id ? folderPathById(tree, id) : null;
    return path ? path.split("/").join(" / ") : "its output folder";
  })();
  const noteInMySpace = !!(note && mySpace && inSpace(note.path, mySpace.path));
  // A page outside every knowledge base can be published into one this person writes drafts in.
  const kbPublishTargets =
    note &&
    !isPage &&
    kbLoad.status === "none" &&
    kbLoad.canEdit &&
    knowledgeBases &&
    openVaultId
      ? publishTargets(knowledgeBases, openVaultId, spaceKb)
      : [];
  // A new, empty note in the picked space (the vault root for the company), then open it. The server decides
  // whether this person may create there; a refusal is reported, not hidden.
  const newNote = async () => {
    if (creating) return;
    setCreating(true);
    try {
      // Inside a team or My notes the page lands in that space's folder.
      const target = currentSpace ? newNoteFolder(currentSpace) : null;
      const docId = await createUntitledNote(
        (relPath, id) =>
          api.createNote({
            vaultId: vault.id,
            relPath,
            folderId: target?.id ?? null,
            docId: id,
          }),
        notes.map((n) => n.path),
        () => crypto.randomUUID(),
        5,
        target?.path ?? "",
      );
      await reloadTree(vault);
      openNote(docId);
    } catch (e) {
      toast(
        `Couldn't create a note: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setCreating(false);
    }
  };
  // "New" › Database: a page with the name typed, in the picked space, that says it is a database
  // whose rows are the pages of one type. Resolves to why it couldn't, or null.
  const newDatabase = async (
    name: string,
    type: string,
  ): Promise<string | null> => {
    if (creating) return "Another page is being made. Try again in a moment.";
    const target = currentSpace ? newNoteFolder(currentSpace) : null;
    const relPath = `${target?.path ? `${target.path}/` : ""}${name}.md`;
    const taken = "There is already a page with that name here.";
    if (notes.some((n) => n.path.toLowerCase() === relPath.toLowerCase()))
      return taken;
    setCreating(true);
    try {
      const docId = crypto.randomUUID();
      const made = (await api.createNote({
        vaultId: vault.id,
        relPath,
        folderId: target?.id ?? null,
        docId,
      })) as {
        docId?: string;
        doc_id?: string;
        id?: string;
      };
      // The server hands back the page already at a path: someone took the name meanwhile.
      if ((made.docId ?? made.doc_id ?? made.id) !== docId) return taken;
      pendingSeed.current = {
        docId,
        text: databaseSeed(type),
        until: Date.now() + 20_000,
      };
      // It says what it is in text that reaches the server a moment after the page does.
      toSort.hide(docId);
      await reloadTree(vault);
      setDbDialog(false);
      openNote(docId);
      return null;
    } catch (e) {
      return `Couldn't create the database: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      setCreating(false);
    }
  };
  // "+ New page" from a table or board: an Untitled page in the folder most of
  // the list's pages live in, opened, and seeded with the list's type (and the
  // board lane) as frontmatter typed into its editor once it is ready — an
  // ordinary edit, so nothing is written over text that is already there.
  const newPageWith = async (
    folder: string,
    props: Record<string, string>,
    emptyKeys: readonly string[] = [],
  ) => {
    if (creating) return;
    setCreating(true);
    try {
      const prefix = folder ? `${folder}/` : "";
      const inFolder = notes
        .filter(
          (n) =>
            n.path.toLowerCase().startsWith(prefix.toLowerCase()) &&
            !n.path.slice(prefix.length).includes("/"),
        )
        .map((n) => n.path.slice(prefix.length));
      const docId = await createUntitledNote(
        (name, id) =>
          api.createNote({
            vaultId: vault.id,
            relPath: prefix + name,
            folderId: null,
            docId: id,
          }),
        inFolder,
        () => crypto.randomUUID(),
      );
      const seed = seedFrontmatter(props, emptyKeys);
      if (seed)
        pendingSeed.current = { docId, text: seed, until: Date.now() + 20_000 };
      // A page made with a type says so in text that reaches the server a moment after the page does.
      // Until then the server lists it as having no type, so it is kept out of To sort meanwhile.
      if (seed && props.type) toSort.hide(docId);
      await reloadTree(vault);
      openNote(docId);
    } catch (e) {
      toast(
        `Couldn't create a page: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setCreating(false);
    }
  };
  // The ⋯ menu: the tools the rail holds (the rail is hidden at phone width),
  // then how properties are shown.
  const menuItems: (MenuItem | "separator")[] = [
    ...DRAWER_TABS.map((tab) => ({
      key: tab,
      label: DRAWER_TAB_TITLE[tab],
      checked: drawer === tab,
      disabled: !note && drawerTabNeedsNote(tab),
      onSelect: () => toggleTool(tab),
    })),
    ...(note
      ? [{ key: "verification", label: "Verification…", onSelect: openVerify }]
      : []),
    "separator",
    {
      key: "properties-source",
      label: "Show properties as YAML",
      checked: propsMode === "source",
      onSelect: () => {
        const next: PropertiesMode =
          propsMode === "source" ? "visible" : "source";
        writePropertiesMode(next);
        setPropsMode(next);
      },
    },
    ...(noteInMySpace
      ? ([
          "separator",
          {
            key: "move-to-team",
            label: "Move to a team…",
            onSelect: () => setMoving(true),
          },
        ] as const)
      : []),
    ...(kbPublishTargets.length > 0
      ? ([
          {
            key: "publish-to-kb",
            label: "Publish to knowledge base…",
            onSelect: () => setPublishingToKb(true),
          },
        ] as const)
      : []),
    // The open page's own Rename / Move / Delete: the row menu's windows, on this page. Like the row
    // menu they add no permission; a refusal is the server's, in plain words.
    ...(note
      ? ([
          "separator",
          {
            key: "rename",
            label: "Rename",
            onSelect: () =>
              setRowDialog({ kind: "rename", target: pageTarget(note) }),
          },
          {
            key: "move",
            label: "Move to…",
            onSelect: () =>
              setRowDialog({ kind: "move", target: pageTarget(note) }),
          },
          {
            key: "export",
            label: "Export…",
            onSelect: () => setExporting(true),
          },
          "separator",
          {
            key: "delete",
            label: "Delete",
            onSelect: () =>
              setRowDialog({ kind: "delete", target: pageTarget(note) }),
          },
        ] as const)
      : []),
  ];
  const sidebarTop = (
    <SidebarTop
      vault={vault}
      vaults={vaults ?? [vault]}
      user={user}
      spaces={
        spaces && currentSpace
          ? {
              all: spaces,
              current: currentSpace,
              onPick: pickSpace,
              onAddSpace: isVaultAdmin
                ? () => {
                    setSheetOpen(false);
                    navigate(settingsHref(vaultKey(vault), "groups"));
                  }
                : null,
            }
          : null
      }
      onSwitchVault={(v) => {
        setSheetOpen(false);
        navigate(vaultHref(vaultKey(v)));
      }}
      onSignOut={() => void onSignOut()}
      spaceSettings={
        spaceEntry
          ? {
              label: "Space settings",
              onSelect: () => {
                setSheetOpen(false);
                navigate(
                  spaceEntry.tab === "kb"
                    ? spaceSettingsHref(vaultKey(vault), spaceEntry.folderId)
                    : spaceVerifiedHref(vaultKey(vault), {
                        folderId: null,
                        groupId: spaceGroupId,
                      }),
                );
              },
            }
          : null
      }
      settings={{
        label: notAdmin ? "Your settings" : "Settings",
        onSelect: () => {
          setSheetOpen(false);
          navigate(settingsHref(vaultKey(vault), notAdmin ? "me" : "general"));
        },
      }}
      onNewNote={() => void newNote()}
      onNewDatabase={() => {
        setSheetOpen(false);
        setDbDialog(true);
      }}
      newNoteBusy={creating}
      onSearch={() => {
        setSheetOpen(false);
        setSearchOpen(true);
      }}
      onCloseSheet={() => setSheetOpen(false)}
      rail={rail}
      // No collapse button where the slim bar never applies (an Automation's review page).
      onCollapse={showFactory ? null : () => toggleRail(true)}
    />
  );
  return (
    <div className="app-shell web-shell">
      <div
        className={`app web-workspace${showList || showInbox ? " has-list" : ""}${showInbox ? " has-inbox" : ""}${(showList && listUp) || showReview ? " list-up" : ""}${rail ? " is-rail" : ""}`}
      >
        <aside
          className={`sidebar web-sidebar${sheetOpen ? " is-sheet-open" : ""}${rail ? " is-rail" : ""}`}
          aria-label="Notes"
          {...railTips.handlers}
        >
          {sidebarTop}
          {showFactory ? (
            <FactorySidebar
              api={api}
              data={factoryData}
              outputLabel={factoryOutputLabel}
              selectedId={factoryRoute?.requestId ?? null}
              onBack={() => {
                setSheetOpen(false);
                navigate(vaultHref(vaultKey(vault)));
              }}
              onOpenRequest={(rid) => {
                setSheetOpen(false);
                if (factoryRoute)
                  navigate(
                    factoryHref(vaultKey(vault), factoryRoute.factoryId, rid),
                  );
              }}
            />
          ) : showSettings ? (
            <nav
              className="web-side-nav web-settings-nav"
              aria-label="Workspace settings"
            >
              <a
                href={vaultHref(vaultKey(vault))}
                className="web-side-nav-row"
                data-rail-tip="Back to notes"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                    return;
                  e.preventDefault();
                  setSheetOpen(false);
                  navigate(vaultHref(vaultKey(vault)));
                }}
              >
                <span className="web-settings-back">{ICON.chevron}</span>
                <span className="web-side-row-label">Back to notes</span>
              </a>
              <div className="web-side-label">Your settings</div>
              <a
                href={settingsHref(vaultKey(vault), "me")}
                className={`web-side-nav-row${settingsTab === "me" ? " is-active" : ""}`}
                aria-current={settingsTab === "me" ? "page" : undefined}
                data-rail-tip="Profile and appearance"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                    return;
                  e.preventDefault();
                  setSheetOpen(false);
                  navigate(settingsHref(vaultKey(vault), "me"));
                }}
              >
                {ICON.person}
                <span className="web-side-row-label">
                  Profile and appearance
                </span>
              </a>
              <a
                href={settingsHref(vaultKey(vault), "helper")}
                className={`web-side-nav-row${settingsTab === "helper" ? " is-active" : ""}`}
                aria-current={settingsTab === "helper" ? "page" : undefined}
                data-rail-tip="Your helper"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                    return;
                  e.preventDefault();
                  setSheetOpen(false);
                  navigate(settingsHref(vaultKey(vault), "helper"));
                }}
              >
                {SETTINGS_ICON.helper}
                <span className="web-side-row-label">Your helper</span>
              </a>
              <a
                href={settingsHref(vaultKey(vault), "my-connections")}
                className={`web-side-nav-row${settingsTab === "my-connections" ? " is-active" : ""}`}
                aria-current={
                  settingsTab === "my-connections" ? "page" : undefined
                }
                data-rail-tip="Connections"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                    return;
                  e.preventDefault();
                  setSheetOpen(false);
                  navigate(settingsHref(vaultKey(vault), "my-connections"));
                }}
              >
                {SETTINGS_ICON["my-connections"]}
                <span className="web-side-row-label">Connections</span>
              </a>
              {isVaultAdmin && (
                <div className="web-side-label">Workspace settings</div>
              )}
              {isVaultAdmin &&
                VAULT_SETTINGS_ROWS.map(({ tab, label }) => (
                  <a
                    key={tab}
                    href={settingsHref(vaultKey(vault), tab)}
                    className={`web-side-nav-row${settingsTab === tab ? " is-active" : ""}`}
                    aria-current={settingsTab === tab ? "page" : undefined}
                    data-rail-tip={label}
                    onClick={(e) => {
                      if (
                        e.metaKey ||
                        e.ctrlKey ||
                        e.shiftKey ||
                        e.button !== 0
                      )
                        return;
                      e.preventDefault();
                      setSheetOpen(false);
                      navigate(settingsHref(vaultKey(vault), tab));
                    }}
                  >
                    {SETTINGS_ICON[tab]}
                    <span className="web-side-row-label">{label}</span>
                  </a>
                ))}
            </nav>
          ) : null}
          {!showSettings && !showFactory && (
            <SidebarSections
              top={
                <a
                  href={vaultHref(vaultKey(vault))}
                  className={`web-side-nav-row${showHome ? " is-active" : ""}`}
                  aria-current={showHome ? "page" : undefined}
                  data-rail-tip="Home"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                      return;
                    e.preventDefault();
                    setSheetOpen(false);
                    setListUp(false);
                    setHomeSignal((n) => n + 1);
                    navigate(vaultHref(vaultKey(vault)));
                  }}
                >
                  <House aria-hidden="true" />
                  <span className="web-sec-label">Home</span>
                </a>
              }
              rail={rail}
              onFactory={(id) => {
                setSheetOpen(false);
                navigate(factoryHref(vaultKey(vault), id));
              }}
              activeFactoryId={null}
              space={currentSpace}
              knowledgeBase={
                // One row in every space that can have a knowledge base (My notes has none).
                currentSpace && currentSpace.kind !== "personal"
                  ? {
                      href: kbHref(vaultKey(vault)),
                      active:
                        showKb ||
                        (showList && list?.kind === "kb") ||
                        (!!pageKbFolder && pageKbFolder === spaceKb?.folderId),
                      onOpen: openKb,
                    }
                  : null
              }
              data={{ ...sidebarData, types: scopedTypes, prefs: sidebarPrefs }}
              starred={
                scoped
                  ? null
                  : {
                      rows: starredRows(sidebarPrefs, notes),
                      activeDocId: note?.docId ?? null,
                      onOpen: openNote,
                    }
              }
              filters={
                savedFilters.filters
                  ? {
                      rows: savedFilters.filters,
                      creating:
                        filterDialog !== null && filterDialog.filter === null,
                      onNew: () => {
                        setSheetOpen(false);
                        setFilterDialog({ filter: null });
                      },
                    }
                  : null
              }
              typeSetup={
                pageTypes.types
                  ? {
                      // A type nobody has a page of yet is listed in the company space only: a team's list is what the team has.
                      defs: scoped ? null : pageTypes.types,
                      creating: typeDialog !== null && typeDialog.name === null,
                      onNew: pageTypes.canEdit
                        ? () => {
                            setSheetOpen(false);
                            setTypeDialog({ type: null, name: null });
                          }
                        : null,
                    }
                  : null
              }
              enabledFeatures={
                myRole && myRole.orgId === orgId ? myRole.enabled : null
              }
              reviewCount={spaceReviewCount}
              inboxHref={reviewHref(vaultKey(vault))}
              inboxActive={showInbox}
              onInbox={() => {
                setSheetOpen(false);
                setListUp(false);
                navigate(reviewHref(vaultKey(vault)));
              }}
              // A list's row is the open one only while that list is on screen (never beside the Inbox or the knowledge base front page).
              list={showList ? list : null}
              onList={pickList}
              myNotes={
                myNotesOn && !scoped
                  ? {
                      active: showList && list?.kind === "mine",
                      onOpen: () => void openMyNotes(),
                    }
                  : null
              }
              folders={
                // The Mac app only, and the company space only: a team or My notes keeps the lists it can scope.
                macFolders && !scoped
                  ? {
                      band: (
                        <MacFoldersBand
                          host={macFolders}
                          orgId={orgId}
                          vaultId={vault.id}
                          folders={macFolderRefs}
                          activeFolderId={
                            showList && list?.kind === "folder"
                              ? list.folderId
                              : null
                          }
                          onOpen={(f) =>
                            pickList({
                              kind: "folder",
                              folderId: f.id,
                              path: f.path,
                            })
                          }
                          onNewPage={(path) => {
                            setSheetOpen(false);
                            void newPageWith(path, {});
                          }}
                          onCreate={async (parentPath, name) => {
                            const parent = parentPath
                              ? macFolderRefs.find(
                                  (f) =>
                                    f.path.toLowerCase() ===
                                    parentPath.toLowerCase(),
                                )
                              : null;
                            const made = await api.createFolder({
                              vaultId: vault.id,
                              name,
                              path: childPath(parentPath, name),
                              parentId: parent?.id ?? null,
                            });
                            const next = await reloadTree(vault);
                            // The server adopts a folder already at that path, even one this person cannot see:
                            // a folder that does not show up afterwards is a name that is taken, not a success.
                            if (
                              !flattenFolders(next).some(
                                (f) => f.id === made.id,
                              )
                            )
                              throw { status: 409 };
                          }}
                          onRename={async (f, name) => {
                            await api.updateFolder(f.id, { name });
                            await reloadTree(vault);
                          }}
                          onRevealFailed={(message) => toast(message, "error")}
                        />
                      ),
                      rail: {
                        key: "folders",
                        label: "Folders",
                        rows: macFolderRefs
                          .filter((f) => !f.path.includes("/"))
                          .sort((a, b) =>
                            a.path.localeCompare(b.path, undefined, {
                              numeric: true,
                              sensitivity: "base",
                            }),
                          )
                          .map((f) => ({
                            key: f.id,
                            icon: <Folder aria-hidden="true" />,
                            label: f.path,
                            active:
                              showList &&
                              list?.kind === "folder" &&
                              list.folderId === f.id,
                            onOpen: () =>
                              pickList({
                                kind: "folder",
                                folderId: f.id,
                                path: f.path,
                              }),
                          })),
                      },
                    }
                  : null
              }
            />
          )}
          <a
            href={settingsHref(vaultKey(vault), "me")}
            className={`web-side-me${showSettings && settingsTab === "me" ? " is-active" : ""}`}
            aria-label={`Your settings (${user.name || user.email})`}
            data-rail-tip="Your settings"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
                return;
              e.preventDefault();
              setSheetOpen(false);
              navigate(settingsHref(vaultKey(vault), "me"));
            }}
          >
            <Avatar label={user.name || user.email} />
            <span className="web-side-me-name">{user.name || user.email}</span>
            <span className="web-side-me-gear" aria-hidden="true">
              {ICON.sliders}
            </span>
          </a>
          {rail && (
            <button
              type="button"
              className="icon-btn web-side-icon web-rail-toggle is-expand"
              aria-label={railButtonLabel(true)}
              aria-keyshortcuts={"Control+\\ Meta+\\"}
              data-tip={`${railButtonLabel(true)} ${railShortcutLabel(navigator.platform || navigator.userAgent)}`}
              onClick={() => toggleRail(false)}
            >
              <PanelLeftOpen aria-hidden="true" />
            </button>
          )}
          {railTips.tip}
        </aside>
        {sheetOpen && (
          <div
            className="web-sheet-scrim"
            onClick={() => setSheetOpen(false)}
            aria-hidden="true"
          />
        )}
        {showInbox && (
          <InboxColumn
            api={api}
            sort={toSort.list}
            hideSorted={toSort.hide}
            reloadSort={toSort.reload}
            feed={reviewFeed}
            reloadFeed={review.reload}
            removeFromFeed={review.remove}
            spaceName={
              currentSpace && currentSpace.kind !== "company"
                ? currentSpace.name
                : null
            }
            selectedDocId={showReview ? null : (note?.docId ?? null)}
            onOpen={(item) => {
              // The Inbox stays beside the page it opened.
              const v =
                (vaults ?? []).find((x) => x.id === item.vaultId) ?? vault;
              setSheetOpen(false);
              setInboxKept(true);
              navigate(noteHref(vaultKey(v), item.docId));
            }}
            onOpenSidebar={() => setSheetOpen(true)}
            onClose={showReview ? null : () => setInboxKept(false)}
            // A filed page shows under its type: the sidebar's Types and every list are read again.
            // (A moment later, once the server has indexed the new type, like a seeded page.)
            onFiled={() =>
              window.setTimeout(() => setSeedTick((n) => n + 1), 3500)
            }
            onApproved={(docId) => {
              if (note?.docId === docId) reloadKb();
            }}
          />
        )}
        {showList && list && (
          <NoteListColumn
            api={api}
            vaultId={vault.id}
            list={list}
            space={currentSpace}
            selectedDocId={note?.docId ?? null}
            onOpen={openNote}
            onClose={() => chooseList(null)}
            onOpenSidebar={() => setSheetOpen(true)}
            // A filter's list is read again when its rules change.
            // And every list when a type's setup changes: which pages are of a type (and so their rows' icons) follows it.
            refreshKey={`${notes.map((n) => `${n.docId}:${n.path}`).join("\n")}${openFilter ? `\n${JSON.stringify(openFilter.rules)}` : ""}\n${typesKey}\n${seedTick}`}
            typeSetup={(() => {
              if (list.kind !== "type" || !pageTypes.types) return null;
              const def = typeDefOf(list.value, pageTypes.types);
              const summary = typeSummary(def);
              // A value pages say that could never be a type's name ("Q/A") has nothing to set up.
              const canSetUp =
                def !== null || typeNameProblem(list.value, [], false) === null;
              const onEdit =
                pageTypes.canEdit && canSetUp
                  ? () =>
                      setTypeDialog({
                        type: def,
                        name: def?.name ?? list.value,
                      })
                  : null;
              return summary || onEdit ? { summary, onEdit } : null;
            })()}
            savedFilter={
              list.kind === "filter" && openFilter
                ? {
                    rules: openFilter.rules,
                    onEdit: () => setFilterDialog({ filter: openFilter }),
                  }
                : null
            }
            openSignal={listSignal}
            source={list.kind === "kb" ? kbListSource : null}
            canAddPage={list.kind !== "kb" || !!sidebarKb?.writes}
            icons={iconEdits}
            jump={list.kind === "kb" ? kbJump : null}
            onJumped={() => setKbJump(null)}
            // A new page of a set-up type starts with the type's properties as empty fields.
            onNewPage={(folder, props) =>
              void newPageWith(
                folder,
                props,
                list.kind === "type"
                  ? typeSeedKeys(
                      typeDefOf(list.value, pageTypes.types),
                      Object.keys(props),
                    )
                  : [],
              )
            }
            onRowMenu={(item, at) =>
              setRowMenu({
                target: {
                  docId: item.docId,
                  path: item.relPath,
                  label: noteLabel(item.relPath),
                  icon: item.icon ?? null,
                  type: item.type ?? null,
                },
                at,
              })
            }
            menuDocId={rowMenu?.target.docId ?? null}
            newPageHome={
              // A remembered team or My notes that has not loaded yet shows the company meanwhile:
              // "+" waits rather than make a page at the shared root.
              spacePending(
                spacePick && spacePick.vaultId === openVaultId
                  ? spacePick.key
                  : null,
                currentSpace?.key ?? null,
                {
                  teams: sidebarData.teamSpacesSettled,
                  personal:
                    myRole !== null &&
                    myRole.orgId === orgId &&
                    (!myNotesOn || spaceAsked === openVaultId),
                },
              )
                ? null
                : list.kind === "kb"
                  ? (sidebarKb?.path ?? null)
                  : list.kind === "folder"
                    ? list.path
                    : list.kind === "mine"
                      ? (mySpace?.path ?? null)
                      : currentSpace && currentSpace.kind !== "company"
                        ? (newNoteFolder(currentSpace)?.path ?? null)
                        : ""
            }
            newPageBusy={creating}
          />
        )}
        <main
          className={`main web-main${drawer && !showReview ? " has-drawer" : ""}${isPage ? " is-page" : ""}${showPageAsk ? " has-page-ask" : ""}`}
        >
          <NoteTopBar
            note={
              !isPage && topNote
                ? { path: topNote.path, label: topNote.label }
                : null
            }
            crumbs={
              !isPage && topNote && kbRow
                ? kbCrumbs(kbRow.path, topNote.path)
                : null
            }
            kb={
              !isPage && kbNote && topNote ? (
                <>
                  <KbSwitch
                    kb={kbNote}
                    side={kbSide}
                    onSide={(side) => setKbPick({ docId: topNote.docId, side })}
                  />
                  <KbActions
                    api={api}
                    docId={topNote.docId}
                    kb={kbNote}
                    side={kbSide}
                    editHandle={editHandle}
                    onDone={reloadKb}
                    onShowDraft={() =>
                      setKbPick({ docId: topNote.docId, side: "draft" })
                    }
                  />
                </>
              ) : null
            }
            page={
              showReview
                ? { label: "Inbox", icon: INBOX_ICON }
                : showKb
                  ? {
                      label: "Knowledge base",
                      icon: <BookOpenCheck aria-hidden="true" />,
                      action: kbNewPage ? (
                        <button
                          type="button"
                          className="web-btn web-topbar-action"
                          disabled={creating}
                          onClick={kbNewPage}
                        >
                          {ICON.plus}
                          <span>New page</span>
                        </button>
                      ) : null,
                    }
                  : showHome
                    ? homePage
                      ? {
                          label: homeSubPageLabel(homePage),
                          icon: ICON.home,
                          parent: {
                            label: "Home",
                            href: vaultHref(vaultKey(vault)),
                            onNavigate: navigate,
                          },
                        }
                      : teamHome?.status === "ready" && open
                        ? {
                            label: teamHome.home.team.name,
                            icon: ICON.home,
                            trail: homeTrail(
                              teamHome.home,
                              open.vault.name,
                              isTeamSpace,
                            ).map((t, i, all) => ({
                              label: t.name,
                              onSelect:
                                i < all.length - 1 && t.opens
                                  ? () => pickTeam(t.groupId)
                                  : undefined,
                            })),
                          }
                        : { label: "Home", icon: ICON.home }
                    : showSpaceSettings
                      ? { label: "Space settings", icon: ICON.gear }
                      : showFactory
                        ? {
                            label:
                              factoryData.factory.status === "ready"
                                ? factoryData.factory.value.name
                                : "Automation",
                            icon: ICON.sparkle,
                          }
                        : showSettings
                          ? settingsTab === "me"
                            ? { label: "Your settings", icon: ICON.person }
                            : settingsTab === "helper"
                              ? {
                                  label: "Your helper",
                                  icon: SETTINGS_ICON.helper,
                                }
                              : settingsTab === "my-connections"
                                ? {
                                    label: "Connections",
                                    icon: SETTINGS_ICON["my-connections"],
                                  }
                                : {
                                    label:
                                      VAULT_SETTINGS_ROWS.find(
                                        (r) => r.tab === settingsTab,
                                      )?.label ?? "Settings",
                                    icon: SETTINGS_ICON[settingsTab],
                                  }
                          : null
            }
            onOpenSidebar={() => setSheetOpen(true)}
            menuItems={menuItems}
            star={
              !isPage && note && sidebarPrefs
                ? {
                    on: isStarred(sidebarPrefs, note.docId),
                    busy: starBusy,
                    onToggle: () => void toggleStar(note.docId),
                  }
                : null
            }
            edit={
              !isPage && note && !kbNote ? (
                <VerifiedEditControl
                  view={verificationView}
                  ui={lockUi}
                  onConfirm={async () => {
                    const view = await api.editVerifiedNote(note.docId);
                    verification.set(view);
                    const h = editHandle.current;
                    setUnlockedDoc({
                      docId: note.docId,
                      text: h && h.docId === note.docId ? h.text() : null,
                    });
                  }}
                  onDone={() => {
                    const h = editHandle.current;
                    const now = h && h.docId === note.docId ? h.text() : null;
                    // Done right after typing beats the server's back-to-review (about a second
                    // later), so read again once that window has passed.
                    for (const ms of recheckAfterDone(
                      unlockedDoc?.text ?? null,
                      now,
                    )) {
                      if (ms === 0) reloadVerification();
                      else window.setTimeout(() => reloadVerification(), ms);
                    }
                    setUnlockedDoc(null);
                  }}
                />
              ) : null
            }
            feedback={
              !isPage && note ? (
                <HelpfulThumbs key={note.docId} api={api} docId={note.docId} />
              ) : null
            }
            share={
              !isPage && note ? (
                <ShareButton
                  state={sharingState}
                  selfId={userId}
                  open={shareOpen}
                  onToggle={() => setShareOpen((o) => !o)}
                  buttonRef={shareButton}
                />
              ) : null
            }
            width={
              !isPage && note
                ? {
                    full: pageWidth === "full",
                    onToggle: () => setPageWidth(togglePageWidth(pageWidth)),
                  }
                : null
            }
          />
          {shareOpen && !isPage && note && (
            <SharePopover
              api={api}
              docId={note.docId}
              state={sharingState}
              reload={reloadSharing}
              selfId={userId}
              noteUrl={`${webHost.publicOrigin()}${noteHref(vaultKey(vault), note.docId)}`}
              anchor={shareButton.current}
              enabledFeatures={
                myRole && myRole.orgId === orgId ? myRole.enabled : null
              }
              onClose={() => setShareOpen(false)}
            />
          )}
          <div className="editor-wrap">
            {showFactory ? (
              <FactoryReviewPage
                api={api}
                data={factoryData}
                requestId={factoryRoute?.requestId ?? null}
                viewerId={userId}
                outputLabel={factoryOutputLabel}
                notes={notes}
                onOpenNote={openNote}
                onPublished={() => void reloadTree(vault)}
              />
            ) : showSpaceSettings ? (
              spaceSettingsRoute.tab === "kb" && spaceSettingsRoute.folderId ? (
                <KnowledgeBaseSettingsPage
                  api={api}
                  folderId={spaceSettingsRoute.folderId}
                  onOpenNote={openNote}
                  onVerifiedTab={() =>
                    navigate(
                      spaceVerifiedHref(vaultKey(vault), {
                        folderId: spaceSettingsRoute.folderId,
                        groupId: null,
                      }),
                    )
                  }
                />
              ) : (
                (() => {
                  // The knowledge base named in the URL says whose space it is; otherwise the URL does.
                  const kbItem = spaceSettingsRoute.folderId
                    ? (kbList?.items.find(
                        (k) => k.folderId === spaceSettingsRoute.folderId,
                      ) ?? null)
                    : null;
                  if (spaceSettingsRoute.folderId && !kbItem) {
                    return (
                      <div
                        className="web-features web-review-quiet"
                        role="status"
                      >
                        {kbList
                          ? "This knowledge base isn't there any more."
                          : "Loading…"}
                      </div>
                    );
                  }
                  const groupId = kbItem
                    ? kbItem.groupId
                    : spaceSettingsRoute.groupId;
                  const kbFolder = kbItem?.canManage
                    ? kbItem.folderId
                    : (kbList?.items.find(
                        (k) =>
                          k.vaultId === vault.id &&
                          k.groupId === groupId &&
                          k.canManage,
                      )?.folderId ?? null);
                  return (
                    <SpaceVerifiedPage
                      api={api}
                      vaultId={vault.id}
                      groupId={groupId}
                      onKnowledgeBase={
                        kbFolder
                          ? () =>
                              navigate(
                                spaceSettingsHref(vaultKey(vault), kbFolder),
                              )
                          : null
                      }
                    />
                  );
                })()
              )
            ) : showSettings && settingsTab === "my-connections" ? (
              <MyConnectionsPage
                key={vault.organizationId}
                api={api}
                orgId={vault.organizationId}
                workspaceName={vault.name}
                localAsk={localAsk}
              />
            ) : showSettings && settingsTab === "helper" ? (
              <HelperSettingsPage notes={shownNotes} />
            ) : showSettings && settingsTab === "me" ? (
              <MySettingsPage
                api={api}
                user={user}
                onNameSaved={setSavedName}
                myNotes={
                  myNotesOn
                    ? {
                        count: myNotesCount,
                        busy: spaceBusy,
                        onOpen: () => void openMyNotes(),
                      }
                    : null
                }
              />
            ) : showSettings ? (
              isVaultAdmin ? (
                settingsTab === "general" ? (
                  <GeneralPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultName={vault.name}
                    isOwner={myRole?.role === "owner"}
                    onOpenGroups={() =>
                      navigate(settingsHref(vaultKey(vault), "groups"))
                    }
                    onDeleted={() => {
                      // A full load of the root, so nothing of the deleted workspace stays in memory.
                      webHost.go("/", true);
                      window.location.reload();
                    }}
                  />
                ) : settingsTab === "members" ? (
                  <MembersPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultName={vault.name}
                    selfId={userId}
                    callerRole={myRole?.role ?? "member"}
                  />
                ) : settingsTab === "groups" ? (
                  <GroupsPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultIds={(vaults ?? [vault])
                      .filter((v) => v.organizationId === vault.organizationId)
                      .map((v) => v.id)}
                    routeGroupId={settingsGroupId}
                    onOpenGroup={(id) =>
                      navigate(settingsHref(vaultKey(vault), "groups", id))
                    }
                    onTeamTreeChanged={
                      vault.organizationId === orgId
                        ? sidebarData.refreshTeamSpaces
                        : undefined
                    }
                  />
                ) : settingsTab === "managed" ? (
                  <ManagedPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultIds={(vaults ?? [vault])
                      .filter((v) => v.organizationId === vault.organizationId)
                      .map((v) => v.id)}
                    onOpenLog={() =>
                      navigate(
                        `${settingsHref(vaultKey(vault), "egress")}?tab=log`,
                      )
                    }
                    onOpenAllowlist={() =>
                      navigate(settingsHref(vaultKey(vault), "egress"))
                    }
                  />
                ) : settingsTab === "usage" ? (
                  <UsagePage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    onOpenNote={(vaultId, docId) => {
                      const v =
                        (vaults ?? []).find((x) => x.id === vaultId) ?? vault;
                      navigate(noteHref(vaultKey(v), docId));
                    }}
                  />
                ) : settingsTab === "system" ? (
                  <SystemPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    initialSearch={webHost.readLocation().search}
                    onTabChange={(tab) =>
                      navigate(
                        `${settingsHref(vaultKey(vault), "system")}?tab=${tab}`,
                        true,
                      )
                    }
                  />
                ) : settingsTab === "service" ? (
                  <ServicePage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultIds={(vaults ?? [vault])
                      .filter((v) => v.organizationId === vault.organizationId)
                      .map((v) => v.id)}
                  />
                ) : settingsTab === "connections" ? (
                  <AdminConnectionsPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    workspaceName={vault.name}
                    onOpenPage={(page) =>
                      navigate(settingsHref(vaultKey(vault), page))
                    }
                  />
                ) : settingsTab === "egress" ? (
                  <EgressPage
                    key={`${vault.organizationId}:${webHost.readLocation().search}`}
                    api={api}
                    orgId={vault.organizationId}
                    vaultIds={(vaults ?? [vault])
                      .filter((v) => v.organizationId === vault.organizationId)
                      .map((v) => v.id)}
                    initialTab={parseEgressTab(webHost.readLocation().search)}
                    onOpenManaged={() =>
                      navigate(settingsHref(vaultKey(vault), "managed"))
                    }
                  />
                ) : settingsTab === "billing" ? (
                  <BillingPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultName={vault.name}
                  />
                ) : settingsTab === "governance" ? (
                  <GovernancePage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaults={(vaults ?? [vault])
                      .filter((v) => v.organizationId === vault.organizationId)
                      .map((v) => ({ id: v.id, name: v.name }))}
                    feed={review.feed}
                    reloadFeed={review.reload}
                    onOpenNote={(item) => {
                      const v =
                        (vaults ?? []).find((x) => x.id === item.vaultId) ??
                        vault;
                      navigate(noteHref(vaultKey(v), item.docId));
                    }}
                  />
                ) : (
                  <FeaturesPage
                    key={vault.organizationId}
                    api={api}
                    orgId={vault.organizationId}
                    vaultName={vault.name}
                  />
                )
              ) : (
                <div className="web-features web-review-quiet">
                  {!myRole || myRole.orgId !== orgId
                    ? "Loading…"
                    : myRole.role === "unknown"
                      ? "Couldn't check your role in this workspace. Reload to try again."
                      : "Only workspace owners and admins can change settings."}
                </div>
              )
            ) : showReview ? (
              <div className="web-inbox-main">
                {INBOX_ICON}
                <p>Pick a page on the left to read it here.</p>
              </div>
            ) : showKb ? (
              <KnowledgeBaseHome
                state={kbHomeState}
                spaceName={currentSpace?.name ?? vault.name}
                spaceKind={kbSpaceKind}
                isAdmin={isVaultAdmin}
                setupBusy={kbSetupBusy}
                onSetup={() => void setUpKb()}
                onNewPage={kbNewPage}
                manage={kbSectionActions}
                onOpenPage={openKbPage}
                onSeeAll={seeAllKb}
              />
            ) : showHome && homePage ? (
              <HomeSubPageView
                key={`${vault.organizationId}:${homePage}`}
                page={homePage}
                api={api}
                vault={vault}
                vaults={vaults ?? [vault]}
                navigate={navigate}
              />
            ) : showHome && teamHome ? (
              <TeamHome
                state={teamHome}
                isSpace={isTeamSpace}
                onOpenTeam={pickTeam}
                onOpenNote={(docId) =>
                  navigate(noteHref(vaultKey(vault), docId))
                }
              />
            ) : showHome ? (
              <HomePage
                key={vault.organizationId}
                api={api}
                vault={vault}
                vaults={vaults ?? [vault]}
                hasNotes={shownNotes.length > 0}
                notes={notes}
                creating={creating}
                onNewNote={() => void newNote()}
                onInvite={() => openTool("people")}
                navigate={navigate}
              />
            ) : kbShowsPublished && kbNote?.published && topNote ? (
              <>
                <KbPublishedDoc
                  key={`${topNote.docId}:${kbNote.published.revision}`}
                  api={api}
                  vaultId={vault.id}
                  path={topNote.path}
                  title={topNote.label}
                  content={kbNote.published.content}
                  notes={kbLinkNotes}
                  onOpenNote={openNote}
                  byline={
                    kbNote.access === "live" ? (
                      // Someone who writes drafts lands here, so the steps say where the draft is.
                      <>
                        <KbByline kb={kbNote} side="published" />
                        <KbSteps kb={kbNote} />
                      </>
                    ) : (
                      <KbByline kb={kbNote} side="published" />
                    )
                  }
                  onOutline={setKbPublishedOutline}
                />
                <KbOutline source={kbPublishedOutline} revision={0} />
              </>
            ) : kbHoldEditor ? (
              <div className="web-kb-pending" aria-busy="true" />
            ) : note ? (
              <>
                <LiveNote
                  key={note.docId}
                  api={api}
                  cache={cache}
                  orgId={orgId}
                  userId={userId}
                  userName={session.user.name}
                  identity={identity}
                  participants={participants}
                  vaultId={vault.id}
                  docId={note.docId}
                  title={note.label}
                  path={note.path}
                  notes={notes}
                  onOpenNote={openNote}
                  propertiesMode={propsMode}
                  onShowSource={() => {
                    writePropertiesMode("source");
                    setPropsMode("source");
                  }}
                  versionPreview={drawer === "history" ? preview : null}
                  editHandle={editHandle}
                  relationKeysFor={relationKeysFor}
                  selectionAsk={selectionAsk}
                  byline={
                    kbNote ? (
                      <>
                        <KbByline
                          kb={kbNote}
                          side="draft"
                          onChanges={() => setKbChangesOpen(true)}
                        />
                        <KbSteps kb={kbNote} />
                      </>
                    ) : (
                      <VerificationByline
                        state={verification.state}
                        onOpen={openVerify}
                      />
                    )
                  }
                  changeMarks={kbSide === "draft" ? kbMarks : null}
                  locked={!kbNote && lockUi.readOnly}
                  database={(config, control) => (
                    <DatabaseView
                      api={api}
                      vaultId={vault.id}
                      docId={note.docId}
                      docPath={note.path}
                      config={config}
                      control={control}
                      typeDef={
                        config.type
                          ? typeDefOf(config.type, pageTypes.types)
                          : null
                      }
                      typeNames={databaseTypeNames}
                      refreshKey={`${treeKey}#${typesKey}#${seedTick}`}
                      onOpen={openNote}
                      onNewRow={(folder, props, emptyKeys) =>
                        void newPageWith(folder, props, emptyKeys)
                      }
                      newBusy={creating}
                      onError={(m) => toast(m, "error")}
                    />
                  )}
                  onRename={async (nextPath) => {
                    try {
                      await api.updateNote(note.docId, { relPath: nextPath });
                    } catch (e) {
                      return renameError(e);
                    }
                    reloadVerification();
                    try {
                      await reloadTree(vault);
                    } catch {
                      /* the rename is saved; the next read of the tree shows it */
                    }
                    return null;
                  }}
                  onTitleRefused={(m) => toast(m, "error")}
                  onChangeIcon={(at, face) =>
                    setIconPick({
                      docId: note.docId,
                      label: note.label,
                      at,
                      current: shownIcon(face.icon, face.type),
                      busy: false,
                      error: null,
                    })
                  }
                  comments={
                    commentThreads
                      ? {
                          threads: commentThreads,
                          active: commentActive,
                          draft: commentDraft,
                          onComment: (anchor) => {
                            setCommentDraft(anchor);
                            setCommentActive(null);
                            setCommentTab("open");
                            openTool("comments");
                          },
                          onOpenThread: (id) => {
                            const t = commentThreads.find((x) => x.id === id);
                            setCommentTab(t?.resolved ? "resolved" : "open");
                            setCommentDraft(null);
                            setCommentActive(id);
                            openTool("comments");
                          },
                          onPlacements: setPlacements,
                        }
                      : undefined
                  }
                />
                {kbNote && (
                  <KbOutline
                    source={editorOutline.source}
                    revision={editorOutline.revision}
                  />
                )}
              </>
            ) : null}
          </div>
          {showPageAsk &&
            note &&
            !showReview &&
            !showSettings &&
            !showFactory &&
            !showSpaceSettings && (
              <PageAsk
                open={askCardOpen}
                onOpenChange={setAskCardOpen}
                orgId={vault.organizationId}
                vaultId={vault.id}
                docId={note.docId}
                pageName={note.label}
                notes={shownNotes}
                editHandle={editHandle}
                onOpenNote={openNote}
                onOpenPanel={() => openTool("ask")}
                status={askStatus}
                asks={asks}
                edits={noteReads.read?.edits ?? null}
                readsSettled={noteReads.flush}
                quote={pinnedQuote}
                onUnpin={() => setPinnedQuote(null)}
                onPersonalize={() => setHelperWindowOpen(true)}
              />
            )}
          {helperWindowOpen && (
            <HelperWindow
              notes={shownNotes}
              onClose={() => {
                setHelperWindowOpen(false);
                // Back to where it was opened from: the floating mascot.
                document
                  .querySelector<HTMLElement>(".web-page-ask-pill")
                  ?.focus();
              }}
            />
          )}
          {selAsk && note && selAsk.docId === note.docId && (
            <SelectionAsk
              key={selAsk.id}
              session={selAsk}
              orgId={vault.organizationId}
              vaultId={vault.id}
              pageName={note.label}
              notes={shownNotes}
              editHandle={editHandle}
              status={askStatus}
              asks={asks}
              onOpenNote={openNote}
              onClosed={() => setSelAsk((s) => (s === selAsk ? null : s))}
            />
          )}
          {!isPage && (
            <NoteRail
              open={drawer}
              hasNote={!!note}
              onToggle={toggleTool}
              onVerify={note ? openVerify : undefined}
              verifyOpen={verifyOpen}
              commentCount={
                commentThreads ? threadCounts(commentThreads).open : 0
              }
            />
          )}
          {drawer &&
            !showReview &&
            !showSettings &&
            !showFactory &&
            !showSpaceSettings && (
              <NoteDrawer
                ready={panelsReady}
                tab={drawer}
                onClose={() => {
                  const was = drawer;
                  dispatchDrawer({ type: "close" });
                  document
                    .querySelector<HTMLButtonElement>(
                      `[data-drawer-toggle="${was}"]`,
                    )
                    ?.focus();
                }}
                docId={note?.docId ?? null}
                notePath={note?.path ?? null}
                vaultId={vault.id}
                canManage={canManage}
                accessEntries={accessEntries}
                ask={
                  drawer === "ask" ? (
                    <AskPanel
                      orgId={vault.organizationId}
                      vaultId={vault.id}
                      vaultName={vault.name}
                      docId={note?.docId ?? null}
                      notes={shownNotes}
                      editHandle={editHandle}
                      onOpenNote={openNote}
                      status={askStatus}
                      asks={asks}
                    />
                  ) : null
                }
                comments={
                  drawer === "comments" && note ? (
                    <CommentsPanel
                      load={comments.load}
                      api={api}
                      placements={placements}
                      active={commentActive}
                      onActivate={(id) => {
                        setCommentDraft(null);
                        setCommentActive(id);
                      }}
                      draft={commentDraft}
                      onDraftDone={() => setCommentDraft(null)}
                      self={{
                        name: session.user.name || session.user.email,
                        color:
                          identity?.color ??
                          presenceUser(userId, session.user.name).color,
                      }}
                      people={
                        mentionPeople &&
                        mentionPeople.orgId === vault.organizationId
                          ? mentionPeople.people
                          : []
                      }
                      onChanged={comments.set}
                      onOpenLink={(target) => {
                        const hit = resolveWikilink(notes, target);
                        if (hit) openNote(hit.docId);
                        else
                          toast(
                            `No note named “${target}” in this workspace.`,
                            "error",
                          );
                      }}
                      tab={commentTab}
                      onTab={setCommentTab}
                    />
                  ) : null
                }
                properties={
                  drawer === "properties" && note ? (
                    <PropertiesSidePanel
                      key={note.docId}
                      api={api}
                      vaultId={vault.id}
                      docId={note.docId}
                      notes={notes}
                      types={pageTypes.types}
                      onOpenNote={openNote}
                      onShowSource={() => {
                        writePropertiesMode("source");
                        setPropsMode("source");
                      }}
                    />
                  ) : null
                }
                activity={
                  drawer === "activity" && note ? (
                    <ActivityPanel
                      key={note.docId}
                      api={api}
                      docId={note.docId}
                    />
                  ) : null
                }
                info={
                  drawer === "info" && note ? (
                    <PageInfoPanel
                      api={api}
                      vaultId={vault.id}
                      docId={note.docId}
                      onOpenNote={openNote}
                    />
                  ) : null
                }
              />
            )}
        </main>
      </div>
      {searchOpen && (
        <QuickOpen
          notes={shownNotes}
          onOpen={openNote}
          onClose={() => setSearchOpen(false)}
          search={
            vault
              ? (q) =>
                  api
                    .searchVault(vault.id, q, { limit: 10 })
                    .then((p) => p.items)
              : undefined
          }
        />
      )}
      {kbChangesOpen && kbNote && kbNote.changes && topNote && (
        <KbChangesDialog
          kb={kbNote}
          title={topNote.label}
          onClose={() => setKbChangesOpen(false)}
          actions={
            actionsFor(kbNote).length > 0 ? (
              <KbActions
                api={api}
                docId={topNote.docId}
                kb={kbNote}
                side={kbSide}
                editHandle={editHandle}
                onDone={() => {
                  setKbChangesOpen(false);
                  reloadKb();
                }}
                onShowDraft={() => {
                  setKbChangesOpen(false);
                  setKbPick({ docId: topNote.docId, side: "draft" });
                }}
              />
            ) : null
          }
        />
      )}
      {verifyOpen && note && !isPage && (
        <VerificationDialog
          api={api}
          orgId={vault.organizationId}
          docId={note.docId}
          knownTypes={(sidebarData.types ?? []).map((t) => t.value)}
          state={
            verification.refreshing ? { status: "loading" } : verification.state
          }
          editHandle={editHandle}
          onView={verification.set}
          onChanged={() => {
            verification.reload();
            reloadReview();
          }}
          onClose={() => setVerifyOpen(false)}
        />
      )}
      {iconPick && (
        <IconPicker
          label={iconPick.label}
          current={iconPick.current}
          at={iconPick.at}
          busy={iconPick.busy}
          error={iconPick.error}
          onPick={saveIcon}
          onReset={iconPick.current.own ? () => saveIcon(null) : null}
          onClose={() => setIconPick(null)}
        />
      )}
      {rowMenu && (
        <RowMenu
          target={rowMenu.target}
          at={rowMenu.at}
          starred={isStarred(sidebarPrefs, rowMenu.target.docId)}
          onAction={onRowAction}
          onClose={() => setRowMenu(null)}
        />
      )}
      {filterDialog && (
        <FilterDialog
          // A new window per filter, so one filter's draft never shows under another's name.
          key={filterDialog.filter?.id ?? "new"}
          api={api}
          vaultId={vault.id}
          filter={filterDialog.filter}
          taken={(savedFilters.filters ?? []).map((f) => f.name)}
          scope={currentSpace ? spaceScope(currentSpace) : {}}
          onSaved={(saved) => {
            const made = filterDialog.filter === null;
            savedFilters.upsert(saved);
            setFilterDialog(null);
            // A new filter opens as the list; an edited one is already there.
            if (made)
              pickList({ kind: "filter", id: saved.id, name: saved.name });
          }}
          onDeleted={(id) => {
            // In one step with the removal, so the list is never read again for a filter that is gone.
            if (rawList?.kind === "filter" && rawList.id === id)
              chooseList({ kind: "all" });
            savedFilters.remove(id);
            setFilterDialog(null);
          }}
          onClose={() => setFilterDialog(null)}
        />
      )}
      {dbDialog && (
        <NewDatabaseDialog
          typeNames={databaseTypeNames}
          where={
            currentSpace && currentSpace.kind !== "company"
              ? `in ${currentSpace.name}`
              : ""
          }
          onCreate={newDatabase}
          onClose={() => setDbDialog(false)}
        />
      )}
      {typeDialog && (
        <TypeDialog
          // A new window per type, so one type's draft never shows under another's name.
          key={typeDialog.name ?? "new"}
          api={api}
          vaultId={vault.id}
          type={typeDialog.type}
          name={typeDialog.name}
          taken={(pageTypes.types ?? []).map((t) => t.name)}
          onSaved={(saved) => {
            const made = typeDialog.name === null;
            // Set up again before the counts came back: its list is wanted, not left.
            if (deletedType.current?.key === saved.key)
              deletedType.current = null;
            pageTypes.upsert(saved);
            setTypeDialog(null);
            // A new type opens as its list; an edited one is already there.
            if (made) pickList({ kind: "type", value: saved.name });
          }}
          onDeleted={(key) => {
            // The counts are read again after this; the effect above then leaves a list no page is in any more.
            deletedType.current = { vaultId: vault.id, key };
            pageTypes.remove(key);
            setTypeDialog(null);
          }}
          onClose={() => setTypeDialog(null)}
        />
      )}
      {rowDialog?.kind === "rename" && (
        <RenamePageDialog
          api={api}
          target={rowDialog.target}
          onRenamed={() => {
            // A rename of a verified page can send it back to review: the open page's byline says so.
            if (note?.docId === rowDialog.target.docId) reloadVerification();
            void afterRowChange(null);
          }}
          onClose={() => setRowDialog(null)}
        />
      )}
      {rowDialog?.kind === "move" && (
        <MovePageDialog
          api={api}
          target={rowDialog.target}
          tree={tree}
          onMoved={(folder) => void afterRowChange(`Moved to ${folder}`)}
          onClose={() => setRowDialog(null)}
        />
      )}
      {rowDialog?.kind === "delete" && (
        <DeletePageDialog
          api={api}
          target={rowDialog.target}
          onDeleted={() =>
            void afterRowChange("Page deleted", rowDialog.target.docId)
          }
          onClose={() => setRowDialog(null)}
        />
      )}
      {rowDialog?.kind === "export" && (
        <ExportDialog
          api={api}
          vaultId={vault.id}
          note={{
            docId: rowDialog.target.docId,
            label: rowDialog.target.label,
          }}
          folder={(() => {
            const f = parentFolder(tree, rowDialog.target.path);
            return f && f.id ? { id: f.id, label: f.label } : null;
          })()}
          onClose={() => setRowDialog(null)}
          onDone={(name) => {
            setRowDialog(null);
            toast(`Exported ${name}`);
          }}
        />
      )}
      {exporting && note && (
        <ExportDialog
          api={api}
          vaultId={vault.id}
          note={{ docId: note.docId, label: note.label }}
          folder={(() => {
            const f = parentFolder(tree, note.path);
            return f && f.id ? { id: f.id, label: f.label } : null;
          })()}
          onClose={() => setExporting(false)}
          onDone={(name) => {
            setExporting(false);
            toast(`Exported ${name}`);
          }}
        />
      )}
      {publishingToKb && note && orgId && kbPublishTargets.length > 0 && (
        <PublishToKbDialog
          api={api}
          orgId={orgId}
          note={{ docId: note.docId, path: note.path, label: note.label }}
          targets={kbPublishTargets}
          onClose={() => setPublishingToKb(false)}
          onDone={(refused) => {
            setPublishingToKb(false);
            if (refused === null)
              toast(
                `"${note.label}" is in the knowledge base and waiting for review.`,
              );
            else
              toast(
                `Moved "${note.label}" into the knowledge base as a Draft. It wasn't submitted: ${refused}`,
                "error",
              );
            // The author was writing in it: keep them on the draft rather than flip to Published.
            setKbPick({ docId: note.docId, side: "draft" });
            void reloadTree(vault);
            reloadKb();
          }}
        />
      )}
      {moving && note && noteInMySpace && (
        <MoveToTeamDialog
          api={api}
          note={{ docId: note.docId, path: note.path, label: note.label }}
          targets={moveTargets(tree, mySpace?.path ?? null)}
          onClose={() => setMoving(false)}
          onMoved={() => {
            setMoving(false);
            toast(`Moved "${note.label}" out of My notes.`);
            void reloadTree(vault);
          }}
        />
      )}
      <Toasts />
    </div>
  );
}

/**
 * A screen with no vault to open. It has no sidebar or vault menu, so the
 * account row (with Sign out) sits under the message. With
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
        <button
          type="submit"
          className="primary web-join-submit"
          disabled={busy || !trimmed}
        >
          {busy ? "Joining…" : "Join workspace"}
        </button>
      </div>
      {error && (
        <p className="web-join-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
      <p className="web-join-hint" id={`${id}-hint`}>
        Workspace owners and admins find the code in Workspace settings,
        Members.
      </p>
    </form>
  );
}
