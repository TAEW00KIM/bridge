import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SettingsModal } from "./components/SettingsPanel";
import { DeviceRequests } from "./components/Devices";
import { useAppSettings } from "./settingsStore";
import { startModel } from "./utils/startModel";
import {
  currentPushSubscription,
  notificationPermission,
  playChime,
  repairPushSubscription,
  showDesktopNotification,
} from "./notifications";
import { shouldShowDesktopNotification } from "./utils/notifyRules";
import { ChevronDown, ChevronUp, Columns2, LayoutGrid, MoreHorizontal, PanelLeft, PanelRight, Pencil, Search, X } from "lucide-react";
import { ApiError, api, getConnectionState, NetworkError, newClientMessageId, subscribeConnection } from "./api";
import { ChunkErrorBoundary } from "./components/ChunkErrorBoundary";
import { tr, useI18n } from "./i18n";
import { Sidebar, type ThreadPreset } from "./components/Sidebar";
import { ThreadView, formatTokenShort, parseUsage } from "./components/ThreadView";
import { Aside, type AsideState } from "./components/Aside";
import { Composer, type SlashAction } from "./components/Composer";
import { RightDrawer, type RightDrawerTab } from "./components/RightDrawer";
import { FileContextMenuHost } from "./components/FileContextMenu";
import type { InlineArtifactPayload } from "./components/DocumentPreview";
import { rankGoThreads, scoreGoMatch } from "./utils/fuzzyGo";
import { canStartSidebarSwipe, classifySwipe, sidebarOpenAfterSwipe } from "./utils/mobileUi";
import { followVisualViewport } from "./utils/viewportSync";
import { shouldAbortOnGlobalEscape } from "./utils/composerShortcuts";
import { buildAgentBandItems, type LiveToolItem } from "./utils/agentBand";
import { getOrderedVisibleThreads } from "./utils/sidebarRows";
import { getCmdDigitShortcut, mergeTurnsWithSnapshot, upsertTurn } from "./utils/threadSync";
import { useLatestHandlers, useSameWhenEqual } from "./utils/stableProps";

const LazyBotPanel = React.lazy(() => import("./components/BotPanel").then((m) => ({ default: m.BotPanel })));
const LazyBotForm = React.lazy(() => import("./components/BotForm").then((m) => ({ default: m.BotForm })));
const LazyMissionBoard = React.lazy(() =>
  import("./components/MissionBoard").then((m) => ({ default: m.MissionBoard }))
);
const LazyGoPalette = React.lazy(() =>
  import("./components/GoPalette").then((m) => ({ default: m.GoPalette }))
);
import type {
  BotSummary,
  CompactingInfo,
  DiagnosticsReport,
  GitSnapshot,
  HandoffRecord,
  HealthInfo,
  PermissionRequestItem,
  ProjectEnvReport,
  ProjectGroup,
  ProjectRecord,
  Provider,
  ProviderInfo,
  QueuedMessage,
  SessionLink,
  SubagentSummary,
  SurfaceActionRequest,
  SurfaceBlockRecord,
  ThreadRecord,
  ToolEventItem,
  TurnRecord,
  WatchdogAlert,
} from "./types";

type DrawerTab = RightDrawerTab;

interface ThreadDrawerState {
  open: boolean;
  tab: DrawerTab;
  previewFile: { path: string; lineHint?: string; nonce: number } | null;
  inlineArtifact: InlineArtifactPayload | null;
  browserUrl: { url: string; nonce: number } | null;
  focusedSubagentId: string | null;
}

const DEFAULT_DRAWER_STATE: ThreadDrawerState = {
  open: false,
  tab: "env",
  previewFile: null,
  inlineArtifact: null,
  browserUrl: null,
  focusedSubagentId: null,
};

function sortProjects(list: ProjectRecord[]): ProjectRecord[] {
  return [...list].sort((a, b) => {
    const ao = a.sort_order ?? 999999;
    const bo = b.sort_order ?? 999999;
    if (ao !== bo) return ao - bo;
    return b.created_at.localeCompare(a.created_at);
  });
}

function sortThreads(list: ThreadRecord[]): ThreadRecord[] {
  return [...list].sort((a, b) => {
    if ((a.archived ? 1 : 0) !== (b.archived ? 1 : 0)) return (a.archived ? 1 : 0) - (b.archived ? 1 : 0);
    const ao = a.sort_order ?? (a.pinned ? -100000 : 100000);
    const bo = b.sort_order ?? (b.pinned ? -100000 : 100000);
    if (ao !== bo) return ao - bo;
    if ((b.pinned || 0) !== (a.pinned || 0)) return (b.pinned || 0) - (a.pinned || 0);
    return b.updated_at.localeCompare(a.updated_at);
  });
}

const DEFAULT_PROVIDER_STORAGE_KEY = "bridge.defaultProvider";
const PARTNER_NAMES = { claude: "Claude", agy: "Neon", codex: "Codex" } as const;
const EMPTY_QUEUE: QueuedMessage[] = [];

const PROVIDER_CHOICES: Array<{ id: Provider; label: string }> = [
  { id: "claude", label: "Claude Code" },
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
];

/** True when the touch starts inside something that scrolls sideways (code block, wide table): leave that swipe alone. */
function isInsideHorizontalScroller(el: HTMLElement | null, stopAt: HTMLElement): boolean {
  for (let node = el; node && node !== stopAt; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const ox = getComputedStyle(node).overflowX;
      if (ox === "auto" || ox === "scroll") return true;
    }
  }
  return false;
}

function isProvider(v: string | null | undefined): v is Provider {
  return v === "claude" || v === "agy" || v === "codex";
}

function pickVerifierProviderFor(
  primary: Provider,
  providers: ProviderInfo[]
): { provider: Provider; hasDistinctInstalled: boolean } {
  const installedOthers = providers.filter((p) => p.installed && p.id !== primary);
  if (installedOthers.length > 0) {
    const preferred =
      primary !== "claude"
        ? installedOthers.find((p) => p.id === "claude") ?? installedOthers[0]
        : installedOthers[0];
    return { provider: preferred.id, hasDistinctInstalled: true };
  }
  return {
    provider: primary === "claude" ? "agy" : "claude",
    hasDistinctInstalled: false,
  };
}

export default function App() {
  const { t, groupLabel } = useI18n();
  const { server: appSettings, device: deviceSettings, updateServer } = useAppSettings();
  const runLimit = appSettings?.general.concurrentRunLimit ?? 5;
  const chosenProvider = appSettings?.general.defaultProvider;
  const [settingsOpen, setSettingsOpen] = useState<{ tab?: string } | null>(() => {
    const q = new URLSearchParams(window.location.search);
    return q.get("settings") ? { tab: q.get("stab") || undefined } : null;
  });
  const deviceSettingsRef = useRef(deviceSettings);
  deviceSettingsRef.current = deviceSettings;
  const selectedThreadIdRef = useRef<string | null>(null);
  const pushSubscribedRef = useRef(false);
  useEffect(() => {
    void currentPushSubscription().then((sub) => {
      pushSubscribedRef.current = Boolean(sub);
    });
  }, [settingsOpen]);
  // Permission granted but the server lost this phone's subscription: pushes stop silently. Check when the app opens
  // or comes back (at most every 30 minutes) and send the subscription again.
  useEffect(() => {
    let lastOk = 0;
    const run = () => {
      if (document.hidden || Date.now() - lastOk < 30 * 60_000) return;
      void repairPushSubscription()
        .then((result) => {
          lastOk = Date.now();
          if (result === "re-sent" || result === "resubscribed") pushSubscribedRef.current = true;
        })
        .catch(() => {});
    };
    run();
    document.addEventListener("visibilitychange", run);
    return () => document.removeEventListener("visibilitychange", run);
  }, []);
  const [themePref, setThemePref] = useState<"system" | "light" | "dark">(() => {
    const saved = localStorage.getItem("bridge-theme");
    if (saved === "dark" || saved === "light") return saved;
    return "system";
  });
  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  );
  const theme: "light" | "dark" = themePref === "system" ? systemTheme : themePref;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth <= 768);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem("bridge-sidebar-width"));
    return Number.isFinite(saved) && saved >= 220 && saved <= 380 ? saved : 268;
  });
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>(() => {
    try {
      const raw = localStorage.getItem("bridge-providers-cache");
      if (raw) {
        const parsed = JSON.parse(raw) as ProviderInfo[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore malformed cache
    }
    return [];
  });
  const [defaultProvider, setDefaultProvider] = useState<Provider>(() => {
    try {
      const saved = localStorage.getItem(DEFAULT_PROVIDER_STORAGE_KEY);
      if (isProvider(saved)) return saved;
    } catch {
      // ignore
    }
    return "claude";
  });

  const handleChangeDefaultProvider = useCallback((next: Provider) => {
    setDefaultProvider(next);
    void updateServer({ general: { defaultProvider: next } });
  }, [updateServer]);
  useEffect(() => {
    if (chosenProvider && chosenProvider !== "auto") setDefaultProvider(chosenProvider);
  }, [chosenProvider]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [botForm, setBotForm] = useState<{ bot: BotSummary | null } | null>(null);
  /** Beside the conversation on wide windows; in its place on phones, so it starts closed there. */
  const [botPanelOpen, setBotPanelOpen] = useState(() => window.innerWidth >= 1100);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(() => {
    try {
      const linked = new URLSearchParams(window.location.search).get("thread");
      if (linked) return linked;
      return localStorage.getItem("bridge-last-thread");
    } catch {
      return null;
    }
  });
  selectedThreadIdRef.current = selectedThreadId;
  const [activeThread, setActiveThread] = useState<ThreadRecord | null>(null);
  const [activeProject, setActiveProject] = useState<ProjectRecord | null>(null);
  const [turns, setTurns] = useState<TurnRecord[]>([]);
  const [hasMoreTurns, setHasMoreTurns] = useState(false);
  const [totalTurns, setTotalTurns] = useState<number | undefined>(undefined);
  const [loadingMoreTurns, setLoadingMoreTurns] = useState(false);
  const [threadLoading, setThreadLoading] = useState(false);
  const [sessionLinks, setSessionLinks] = useState<SessionLink[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffRecord[]>([]);
  const [running, setRunning] = useState(false);
  const [runStage, setRunStage] = useState("");
  const [boardOpen, setBoardOpen] = useState(false);
  const [drawerByThread, setDrawerByThread] = useState<Record<string, ThreadDrawerState>>({});
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem("bridge-drawer-width"));
    return Number.isFinite(saved) && saved >= 320 && saved <= 1200 ? saved : 480;
  });
  const drawerThreadId = activeThread?.id ?? selectedThreadId;
  const currentDrawer = (drawerThreadId ? drawerByThread[drawerThreadId] : undefined) ?? DEFAULT_DRAWER_STATE;
  const drawerOpen = currentDrawer.open;
  const drawerTab = currentDrawer.tab;
  const previewRequest = currentDrawer.previewFile;
  const artifactRequest = currentDrawer.inlineArtifact;
  const browserRequest = currentDrawer.browserUrl;
  const focusedSubagentId = currentDrawer.focusedSubagentId;

  const updateThreadDrawer = useCallback(
    (targetThreadId: string | null, updater: (prev: ThreadDrawerState) => ThreadDrawerState) => {
      if (!targetThreadId) return;
      setDrawerByThread((map) => {
        const prev = map[targetThreadId] ?? DEFAULT_DRAWER_STATE;
        const next = updater(prev);
        if (next === prev) return map;
        const nextMap: Record<string, ThreadDrawerState> = { ...map };
        // Re-insert touched key at the end so oldest entries can be pruned cleanly
        delete nextMap[targetThreadId];
        nextMap[targetThreadId] = next;
        const keys = Object.keys(nextMap);
        if (keys.length > 8) {
          for (const k of keys.slice(0, keys.length - 8)) {
            delete nextMap[k];
          }
        }
        return nextMap;
      });
    },
    []
  );

  const setDrawerOpen = useCallback(
    (nextOrFn: boolean | ((open: boolean) => boolean)) => {
      updateThreadDrawer(drawerThreadId, (prev) => {
        const nextOpen = typeof nextOrFn === "function" ? nextOrFn(prev.open) : nextOrFn;
        return { ...prev, open: nextOpen };
      });
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const setDrawerTab = useCallback(
    (nextTab: DrawerTab) => {
      updateThreadDrawer(drawerThreadId, (prev) => ({ ...prev, tab: nextTab }));
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const setFocusedSubagentId = useCallback(
    (nextId: string | null) => {
      updateThreadDrawer(drawerThreadId, (prev) => ({ ...prev, focusedSubagentId: nextId }));
    },
    [drawerThreadId, updateThreadDrawer]
  );
  const [git, setGit] = useState<GitSnapshot | null>(null);
  const [envReport, setEnvReport] = useState<ProjectEnvReport | null>(null);
  const [errorBanner, setErrorBanner] = useState("");
  const [infoBanner, setInfoBanner] = useState("");
  const [rewindUndo, setRewindUndo] = useState<{
    threadId: string;
    undoToken: string;
    removedCount: number;
  } | null>(null);
  const [composerPrefill, setComposerPrefill] = useState<{ text: string; nonce: number } | null>(null);
  const [pendingPermissions, setPendingPermissions] = useState<PermissionRequestItem[]>([]);
  const [aside, setAside] = useState<AsideState | null>(null);
  /** Leaving the question ends it on the server, too: it takes one at a time. */
  const asideRequest = useRef<AbortController | null>(null);
  const [surfaces, setSurfaces] = useState<SurfaceBlockRecord[]>([]);
  const [watchdogAlert, setWatchdogAlert] = useState<WatchdogAlert | null>(null);
  const [pinRequest, setPinRequest] = useState(0);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [topbarMoreOpen, setTopbarMoreOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [topbarEditingTitle, setTopbarEditingTitle] = useState(false);
  const [topbarTitleDraft, setTopbarTitleDraft] = useState("");
  const [searchMatchCount, setSearchMatchCount] = useState(0);
  const [searchMatchIdx, setSearchMatchIdx] = useState(0);
  const [goPalette, setGoPalette] = useState<{ open: boolean; query: string }>({
    open: false,
    query: "",
  });

  // agent-band live tool items scoped strictly to selectedThreadId (finished items linger 15s)
  const [bandItems, setBandItems] = useState<LiveToolItem[]>([]);
  const runStartByThreadRef = useRef<Map<string, number>>(new Map());
  const [streamReconnectKey, setStreamReconnectKey] = useState(0);
  const eventsRef = useRef<EventSource | null>(null);
  /** A list changed while the window was hidden. Outlives a reconnect of the event stream. */
  const missedWhileHiddenRef = useRef(false);
  const [threadStreamKey, setThreadStreamKey] = useState(0);
  const threadStreamRetryRef = useRef(0);
  const threadStreamStaleRef = useRef(false);
  const eventsRetryRef = useRef(0);
  const conn = useSyncExternalStore(subscribeConnection, getConnectionState);
  const wasRunningRef = useRef(false);
  const activeThreadTitleRef = useRef("");
  const drawerOpenRef = useRef(drawerOpen);
  const drawerTabRef = useRef(drawerTab);
  const detailReqSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const loadedTurnsThreadIdRef = useRef<string | null>(null);
  const inFlightSseTurnsRef = useRef<{ threadId: string; ids: Set<string> } | null>(null);
  const threadDetailCacheRef = useRef<
    Map<
      string,
      {
        thread: ThreadRecord;
        project: ProjectRecord;
        turns: TurnRecord[];
        totalTurns?: number;
        hasMoreTurns?: boolean;
        handoffs: HandoffRecord[];
        links: SessionLink[];
        surfaces?: SurfaceBlockRecord[];
      }
    >
  >(new Map());
  const fullLoadedThreadsRef = useRef<Set<string>>(new Set());
  const bootstrapLoadedRef = useRef(false);
  const refreshGitRef = useRef<(projectId?: string, threadId?: string) => Promise<void>>(async () => {});
  const refreshEnvRef = useRef<(projectId?: string) => Promise<void>>(async () => {});

  useEffect(() => {
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(() => {
    drawerTabRef.current = drawerTab;
  }, [drawerTab]);

  useEffect(() => {
    activeThreadTitleRef.current = activeThread?.title || "";
  }, [activeThread?.title]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (themePref === "system") localStorage.removeItem("bridge-theme");
    else localStorage.setItem("bridge-theme", themePref);
  }, [theme, themePref]);

  // Prune finished agent-band items after 15 seconds (only run interval while finished items exist)
  const hasFinishedBandItems = bandItems.some((item) => Boolean(item.finishedAt));
  useEffect(() => {
    if (!hasFinishedBandItems) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setBandItems((prev) => {
        const next = prev.filter((item) => !item.finishedAt || now - item.finishedAt < 15_000);
        return next.length === prev.length ? prev : next;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [hasFinishedBandItems]);

  const toggleDrawer = useCallback(() => {
    setDrawerOpen((open) => {
      // From 1180 px on there is room for all three; below that the list makes way.
      if (!open && window.innerWidth < 1180) setSidebarCollapsed(true);
      return !open;
    });
  }, [setDrawerOpen]);

  const handleSidebarWidthChange = useCallback((next: number) => {
    setSidebarWidth(next);
    localStorage.setItem("bridge-sidebar-width", String(Math.round(next)));
  }, []);

  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  // The list slides only when it is opened or closed, not when the window is first drawn.
  const sideSeen = useRef(sidebarCollapsed);
  const [sideMoved, setSideMoved] = useState(false);
  useLayoutEffect(() => {
    if (sideSeen.current !== sidebarCollapsed) setSideMoved(true);
    sideSeen.current = sidebarCollapsed;
  }, [sidebarCollapsed]);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const [drawerMounted, setDrawerMounted] = useState(drawerOpen);
  const [drawerVisualOpen, setDrawerVisualOpen] = useState(drawerOpen);
  const prevDrawerThreadRef = useRef<string | null>(drawerThreadId);
  // The drawer slides when it is opened or closed, not when another session brings its own.
  const drawerSeen = useRef(drawerOpen);
  const [drawerMoved, setDrawerMoved] = useState(false);

  useLayoutEffect(() => {
    const isMobile = window.innerWidth <= 768;
    const threadChanged = prevDrawerThreadRef.current !== drawerThreadId;
    prevDrawerThreadRef.current = drawerThreadId;
    if (threadChanged) setDrawerMoved(false);
    else if (drawerSeen.current !== drawerOpen) setDrawerMoved(true);
    drawerSeen.current = drawerOpen;
    if (drawerOpen) {
      setDrawerMounted(true);
      if (!isMobile || threadChanged) {
        setDrawerVisualOpen(true);
        return;
      }
      setDrawerVisualOpen(false);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setDrawerVisualOpen(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    if (threadChanged) {
      setDrawerVisualOpen(false);
      setDrawerMounted(false);
      return;
    }
    setDrawerVisualOpen(false);
    const timer = window.setTimeout(() => setDrawerMounted(false), 300);
    return () => window.clearTimeout(timer);
  }, [drawerOpen, drawerThreadId]);

  const swipeStartRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastT: number;
    vx: number;
    open: boolean;
    panelW: number;
    locked: boolean;
    aborted: boolean;
  } | null>(null);

  // While a sidebar drag is horizontal, ask the browser not to scroll the transcript under the finger. React touch
  // listeners are passive, so this is a native listener; it classifies on its own because it runs before React's
  // handler locks the drag. iOS ignores it once its own scroll has started, so it only helps on the first moves.
  const shellRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const onMove = (ev: TouchEvent) => {
      const drag = swipeStartRef.current;
      if (!drag || drag.aborted || ev.touches.length !== 1 || !ev.cancelable) return;
      const dx = ev.touches[0].clientX - drag.startX;
      const dy = ev.touches[0].clientY - drag.startY;
      const towardTarget = drag.open ? dx < 0 : dx > 0;
      if (drag.locked || (towardTarget && classifySwipe(dx, dy) === "horizontal")) ev.preventDefault();
    };
    el.addEventListener("touchmove", onMove, { passive: false });
    return () => el.removeEventListener("touchmove", onMove);
  }, []);

  // Sync the shell to visualViewport on mobile so the composer hugs the iOS keyboard
  useEffect(() => {
    // ?vvdebug=1 (remembered) shows live viewport numbers for diagnosing keyboard gaps on a real phone; ?vvdebug=0 hides
    const debugParam = new URLSearchParams(window.location.search).get("vvdebug");
    if (debugParam === "1") window.localStorage.setItem("bridge.vvdebug", "1");
    if (debugParam === "0") window.localStorage.removeItem("bridge.vvdebug");
    let debugEl: HTMLDivElement | null = null;
    if (window.localStorage.getItem("bridge.vvdebug") === "1") {
      debugEl = document.createElement("div");
      debugEl.className = "vv-debug";
      document.body.appendChild(debugEl);
    }
    const stop = followVisualViewport(window, (line) => {
      if (debugEl) debugEl.textContent = line;
    });
    return () => {
      stop();
      debugEl?.remove();
    };
  }, []);

  useEffect(() => {
    if (selectedThreadId) {
      localStorage.setItem("bridge-last-thread", selectedThreadId);
    }
  }, [selectedThreadId]);

  const orderedVisibleThreads = useMemo(
    () => getOrderedVisibleThreads(projects, threads),
    [projects, threads]
  );

  useEffect(() => {
    const onOpenSettings = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: string } | undefined>).detail?.tab;
      setSettingsOpen((cur) => (tab ? { tab } : cur ?? {}));
    };
    window.addEventListener("bridge:open-settings", onOpenSettings);
    return () => window.removeEventListener("bridge:open-settings", onOpenSettings);
  }, []);

  useEffect(() => {
    const onCaptureKey = (e: KeyboardEvent) => {
      const digitShortcut = getCmdDigitShortcut(e);
      if (digitShortcut !== null) {
        if (e.repeat) {
          e.preventDefault();
          return;
        }
        const target = orderedVisibleThreads[digitShortcut - 1];
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          stableHandlersRef.current.handleSelectThread(target.id);
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === ",") {
        // Browser/PWA path. In the Electron app the menu accelerator takes Cmd+, and sends bridge:open-settings.
        e.preventDefault();
        setSettingsOpen((cur) => cur ?? {});
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setBoardOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setGoPalette((cur) => ({ open: !cur.open, query: "" }));
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setThreadSearchOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        toggleDrawer();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setDrawerOpen((open) => {
          if (open && drawerTab === "terminal") return false;
          setDrawerTab("terminal");
          return true;
        });
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        if (orderedVisibleThreads.length < 2) return;
        const idx = orderedVisibleThreads.findIndex((t) => t.id === selectedThreadId);
        const dir = e.key === "]" ? 1 : -1;
        const next =
          orderedVisibleThreads[(idx + dir + orderedVisibleThreads.length) % orderedVisibleThreads.length];
        if (next) {
          stableHandlersRef.current.handleSelectThread(next.id);
        }
      }
    };
    const onBubbleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const targetEl = e.target as HTMLElement | null;
        const tag = targetEl?.tagName?.toUpperCase() ?? "";
        const insideTerminal = Boolean(targetEl?.closest(".xterm"));
        const insideEditableInput =
          tag === "INPUT" ||
          tag === "SELECT" ||
          Boolean(targetEl?.isContentEditable);
        const hasOpenOverlay = Boolean(
          goPalette.open || settingsOpen || threadSearchOpen || boardOpen
        );
        if (
          shouldAbortOnGlobalEscape({
            key: e.key,
            defaultPrevented: e.defaultPrevented,
            isComposing: e.isComposing,
            running: running || partnerRunning,
            hasOpenOverlay,
            insideTerminal,
            insideEditableInput,
          })
        ) {
          e.preventDefault();
          void stableHandlersRef.current.handleAbort();
        }
      }
    };
    window.addEventListener("keydown", onCaptureKey, true);
    window.addEventListener("keydown", onBubbleKey, false);
    return () => {
      window.removeEventListener("keydown", onCaptureKey, true);
      window.removeEventListener("keydown", onBubbleKey, false);
    };
  }, [
    toggleDrawer,
    drawerTab,
    orderedVisibleThreads,
    selectedThreadId,
    running,
    activeThread?.partnerRunning,
    goPalette.open,
    settingsOpen,
    threadSearchOpen,
    boardOpen,
  ]);

  const loadBootstrap = useCallback(async () => {
    let savedPref: Provider | null = null;
    try {
      const raw = localStorage.getItem(DEFAULT_PROVIDER_STORAGE_KEY);
      if (isProvider(raw)) savedPref = raw;
    } catch {
      // ignore
    }

    // Fetch slow CLI provider catalog independently so it never blocks initial sidebar/thread render
    const providersPromise = api
      .listProviders()
      .then((provRes) => {
        setProviders(provRes.providers);
        try {
          localStorage.setItem("bridge-providers-cache", JSON.stringify(provRes.providers));
        } catch {
          // ignore quota error
        }
        return provRes;
      })
      .catch(() => null);

    void api
      .listBots()
      .then((res) => setBots(res.bots))
      .catch(() => {});
    const [h, pRes, tRes, settingsRes] = await Promise.all([
      api.health(),
      api.listProjects(),
      api.listThreads(),
      api.getSettings().catch(() => null),
    ]);
    setHealth(h);
    const chosen = settingsRes?.settings.general.defaultProvider;
    if (savedPref) {
      // One-time move of the old per-device choice into the shared settings; the key is then dropped so a
      // later "auto" choice in Settings is not overwritten again.
      if (chosen === "auto") void updateServer({ general: { defaultProvider: savedPref } });
      try {
        localStorage.removeItem(DEFAULT_PROVIDER_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    const oldBusy = localStorage.getItem("bridge-busy-send-mode");
    if (oldBusy === "queue" || oldBusy === "interrupt") {
      if (settingsRes?.settings.general.busySendMode === "steer") void updateServer({ general: { busySendMode: oldBusy } });
    }
    if (oldBusy) localStorage.removeItem("bridge-busy-send-mode");
    if (chosen && chosen !== "auto") {
      setDefaultProvider(chosen);
    } else if (savedPref) {
      setDefaultProvider(savedPref);
    }
    setProjects(sortProjects(pRes.projects));
    const sorted = sortThreads(tRes.threads);
    setThreads(sorted);
    bootstrapLoadedRef.current = true;
    setSelectedThreadId((prev) => {
      if (prev && sorted.some((t) => t.id === prev && !t.archived)) return prev;
      // Opened from a push notification: /?thread=<id>
      const linked = new URLSearchParams(window.location.search).get("thread");
      if (linked && sorted.some((t) => t.id === linked)) return linked;
      const saved = localStorage.getItem("bridge-last-thread");
      if (saved && sorted.some((t) => t.id === saved && !t.archived)) return saved;
      return sorted.find((t) => !t.archived)?.id ?? sorted[0]?.id ?? null;
    });

    void providersPromise.then((provRes) => {
      if (!provRes) return;
      const installedIds = provRes.providers.filter((p) => p.installed).map((p) => p.id);
      const serverDefault = isProvider(provRes.defaultProvider) ? provRes.defaultProvider : null;
      const resolvedDefault: Provider =
        chosen && chosen !== "auto"
          ? chosen
          : savedPref && (installedIds.length === 0 || installedIds.includes(savedPref))
            ? savedPref
            : serverDefault && (installedIds.length === 0 || installedIds.includes(serverDefault))
              ? serverDefault
              : installedIds[0] ?? serverDefault ?? savedPref ?? "claude";
      setDefaultProvider(resolvedDefault);
    });
  }, [updateServer]);

  // Global SSE for live sidebar sync when Main spawns sessions via MCP or background sessions request approval
  useEffect(() => {
    const es = new EventSource("/api/events");
    eventsRef.current = es;
    let threadsTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    es.onopen = () => {
      eventsRetryRef.current = 0;
      window.dispatchEvent(new Event("bridge:devices-changed"));
    };
    // The browser retries a dropped stream on its own, but gives up for good after a refused answer (a 403 right
    // after wake, a restarted server). A closed stream is recreated with a growing delay.
    es.onerror = () => {
      // Tell the connection banner right away instead of waiting for the next health poll
      if (!getConnectionState().down) void api.health().catch(() => {});
      if (es.readyState !== es.CLOSED || retryTimer) return;
      // Says so on the screen when it was refused because the Mac is busy.
      void api.getSettings().catch(() => {});
      const delay = Math.min(1000 * 2 ** eventsRetryRef.current, 30_000);
      eventsRetryRef.current += 1;
      retryTimer = setTimeout(() => setStreamReconnectKey((k) => k + 1), delay);
    };
    // While nobody looks at the window the lists are not read on every event (157 KB each time on a busy day), only
    // once when it comes back.
    const refreshThreads = () => {
      if (document.hidden) {
        missedWhileHiddenRef.current = true;
        return;
      }
      if (threadsTimer) return;
      threadsTimer = setTimeout(() => {
        threadsTimer = null;
        void api
          .listThreads()
          .then((res) => setThreads(sortThreads(res.threads)))
          .catch(() => {});
        void api
          .listBots()
          .then((res) => setBots(res.bots))
          .catch(() => {});
      }, 180);
    };
    const refreshProjects = () => {
      void api
        .listProjects()
        .then((res) => setProjects(res.projects))
        .catch(() => {});
    };
    // The sessions are read again whenever the window comes back (the resume sync further down); the bots are not.
    const onShown = () => {
      if (document.hidden || !missedWhileHiddenRef.current) return;
      missedWhileHiddenRef.current = false;
      void api
        .listBots()
        .then((res) => setBots(res.bots))
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onShown);
    es.addEventListener("threads_changed", refreshThreads);
    es.addEventListener("projects_changed", refreshProjects);
    es.addEventListener("run_state", refreshThreads);
    es.addEventListener("compact_state", refreshThreads);
    es.addEventListener("permission_request", refreshThreads);
    es.addEventListener("permission_resolved", refreshThreads);
    es.addEventListener("devices_changed", () => window.dispatchEvent(new Event("bridge:devices-changed")));
    es.addEventListener("settings_changed", () => window.dispatchEvent(new Event("bridge:settings-changed")));
    es.addEventListener("notify", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          threadId?: string;
          notification?: { event: string; title: string; body: string; level?: string };
        };
        const n = data.notification;
        if (!n) return;
        const dev = deviceSettingsRef.current;
        const scopeOk = dev.notifyScope === "all" || !data.threadId || data.threadId === selectedThreadIdRef.current;
        const hidden = document.hidden || !document.hasFocus();
        if (dev.notifySound && scopeOk && !(pushSubscribedRef.current && document.hidden)) playChime(n.level);
        const show = shouldShowDesktopNotification({
          mode: dev.notifyDesktop,
          scope: dev.notifyScope,
          eventThreadId: data.threadId ?? null,
          selectedThreadId: selectedThreadIdRef.current,
          windowHidden: hidden,
          pushSubscribed: pushSubscribedRef.current,
          permission: notificationPermission(),
        });
        if (show) {
          showDesktopNotification(n.title, n.body, () => {
            if (data.threadId) stableHandlersRef.current.handleSelectThread(data.threadId);
          });
        }
      } catch {
        // ignore malformed event
      }
    });
    // A push notification was tapped while Bridge was already open
    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; threadId?: string | null };
      if (msg?.type === "bridge:open-thread" && msg.threadId) {
        stableHandlersRef.current.handleSelectThread(msg.threadId);
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    return () => {
      if (threadsTimer) clearTimeout(threadsTimer);
      if (retryTimer) clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onShown);
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
      es.close();
    };
  }, [streamReconnectKey]);

  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let cancelled = false;
    const runBootstrap = () => {
      void loadBootstrap().catch(() => {
        if (cancelled || bootstrapLoadedRef.current) return;
        const delay = Math.min(2000 * 2 ** attempt, 16_000);
        attempt += 1;
        retryTimer = setTimeout(runBootstrap, delay);
      });
    };
    runBootstrap();
    const timer = setInterval(() => {
      if (document.hidden) return;
      void api
        .health()
        .then((h) => {
          setHealth(h);
          if (h.activeThreadIds) {
            const activeSet = new Set(h.activeThreadIds);
            setThreads((prev) =>
              prev.map((t) =>
                Boolean(t.running) === activeSet.has(t.id) ? t : { ...t, running: activeSet.has(t.id) }
              )
            );
          }
        })
        .catch(() => {});
    }, 15_000);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(timer);
    };
  }, [loadBootstrap]);

  const DEFAULT_TURN_LIMIT = 60;

  const loadThreadDetail = useCallback(async (id: string, opts?: { full?: boolean }) => {
    detailAbortRef.current?.abort();
    const ac = new AbortController();
    detailAbortRef.current = ac;
    const reqSeq = ++detailReqSeqRef.current;
    const tracker = { threadId: id, ids: new Set<string>() };
    inFlightSseTurnsRef.current = tracker;
    const wantFull = Boolean(opts?.full || fullLoadedThreadsRef.current.has(id));
    if (opts?.full) setLoadingMoreTurns(true);

    let detail: Awaited<ReturnType<typeof api.getThreadDetail>>;
    try {
      detail = await api.getThreadDetail(
        id,
        wantFull ? { signal: ac.signal } : { signal: ac.signal, turnLimit: DEFAULT_TURN_LIMIT }
      );
    } catch (err) {
      if (opts?.full && selectedThreadIdRef.current === id) setLoadingMoreTurns(false);
      if (ac.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      throw err;
    }
    // Discard stale responses from earlier thread switches or superseded refreshes
    if (reqSeq !== detailReqSeqRef.current || selectedThreadIdRef.current !== id) return;

    const sameThread = loadedTurnsThreadIdRef.current === id;
    loadedTurnsThreadIdRef.current = id;
    if (inFlightSseTurnsRef.current === tracker) {
      inFlightSseTurnsRef.current = null;
    }

    const nextHasMore = Boolean(detail.hasMoreTurns);
    const nextTotal = detail.totalTurns ?? detail.turns.length;
    if (!nextHasMore) fullLoadedThreadsRef.current.add(id);

    setThreadLoading(false);
    setLoadingMoreTurns(false);
    setHasMoreTurns(nextHasMore);
    setTotalTurns(nextTotal);
    setActiveThread(detail.thread);
    setActiveProject(detail.project);
    let mergedSnapshot = detail.turns;
    setTurns((prev) => {
      mergedSnapshot = mergeTurnsWithSnapshot(prev, detail.turns, {
        sameThread,
        inFlightSseTurnIds: tracker.ids,
      });
      return mergedSnapshot;
    });
    const nextLinks = detail.links ?? [];
    const nextSurfaces = detail.surfaces ?? [];
    setHandoffs(detail.handoffs);
    setSessionLinks(nextLinks);
    setSurfaces(nextSurfaces);
    setWatchdogAlert(detail.watchdogAlert ?? null);
    setDiagnostics(detail.diagnostics ?? null);
    if (detail.pendingPermissions) {
      setPendingPermissions(detail.pendingPermissions);
    }
    // Keep a bounded 16-entry LRU cache so Cmd+1..9 switching renders immediately with zero flash
    const cache = threadDetailCacheRef.current;
    cache.delete(id);
    cache.set(id, {
      thread: detail.thread,
      project: detail.project,
      turns: mergedSnapshot,
      totalTurns: nextTotal,
      hasMoreTurns: nextHasMore,
      handoffs: detail.handoffs,
      links: nextLinks,
      surfaces: nextSurfaces,
    });
    if (cache.size > 16) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    const isRun = Boolean(detail.thread.running);
    setRunning(isRun);
    wasRunningRef.current = isRun;
    setRunStage("");
    if (isRun) {
      // Two turns run while a message sent into the first one waits to be read: the first has the tools.
      const runningTurn = detail.turns.find((trItem) => trItem.status === "running");
      if (runningTurn?.tool_events_json && runningTurn.tool_events_json !== "[]") {
        try {
          const parsed = JSON.parse(runningTurn.tool_events_json) as ToolEventItem[];
          const fallbackStart = Date.parse(runningTurn.created_at) || Date.now();
          const restored: LiveToolItem[] = parsed
            .filter((tool) => tool.status === "running")
            .map((tool) => ({
              id: `tool:${runningTurn.id}:${tool.id}`,
              threadId: id,
              label: tool.summary,
              startedAt: fallbackStart,
              status: "running",
            }));
          setBandItems(restored);
        } catch {
          setBandItems([]);
        }
      } else {
        setBandItems([]);
      }
    } else {
      setBandItems([]);
    }
  }, []);

  const refreshGit = useCallback(
    async (projectId?: string, threadId?: string) => {
      const pid = projectId ?? activeProject?.id;
      const tid = threadId ?? activeThread?.id;
      if (!pid) return;
      const snap = await api.getGit(pid, tid).catch(() => null);
      setGit(snap);
    },
    [activeProject?.id, activeThread?.id]
  );

  const refreshEnv = useCallback(
    async (projectId?: string) => {
      const pid = projectId ?? activeProject?.id;
      if (!pid) return;
      const rep = await api.getEnv(pid).catch(() => null);
      setEnvReport(rep);
    },
    [activeProject?.id]
  );

  refreshGitRef.current = refreshGit;
  refreshEnvRef.current = refreshEnv;

  // Keep the active thread's cached turns synced with live SSE updates so returning to it is instant and fresh
  useEffect(() => {
    const id = loadedTurnsThreadIdRef.current;
    if (!id || id !== selectedThreadId) return;
    const entry = threadDetailCacheRef.current.get(id);
    if (entry && entry.turns !== turns) {
      entry.turns = turns;
    }
  }, [turns, selectedThreadId]);

  // Warm the top 5 Cmd+1..5 threads sequentially on local desktop only.
  // On remote Tailscale / mobile connections, avoid saturating HTTP/1.1 slots and DERP bandwidth with multi-thread prefetches.
  const topWarmKey = orderedVisibleThreads
    .slice(0, 5)
    .map((th) => th.id)
    .join("|");
  useEffect(() => {
    if (!topWarmKey) return;
    const h = window.location.hostname;
    const isLocalHost = h === "127.0.0.1" || h === "localhost" || h === "::1";
    if (!isLocalHost || window.innerWidth < 900) return;
    let cancelled = false;
    const ids = topWarmKey.split("|");
    const timer = setTimeout(() => {
      void (async () => {
        for (const id of ids) {
          if (cancelled) return;
          if (id === selectedThreadIdRef.current) continue;
          if (threadDetailCacheRef.current.has(id)) continue;
          try {
            const detail = await api.getThreadDetail(id, { turnLimit: DEFAULT_TURN_LIMIT, silent: true });
            if (cancelled) return;
            const cache = threadDetailCacheRef.current;
            if (!cache.has(id)) {
              cache.set(id, {
                thread: detail.thread,
                project: detail.project,
                turns: detail.turns,
                totalTurns: detail.totalTurns ?? detail.turns.length,
                hasMoreTurns: Boolean(detail.hasMoreTurns),
                handoffs: detail.handoffs,
                links: detail.links ?? [],
                surfaces: detail.surfaces ?? [],
              });
              if (cache.size > 16) {
                const oldestKey = cache.keys().next().value;
                if (oldestKey) cache.delete(oldestKey);
              }
            }
          } catch {
            // ignore background prewarm errors
          }
        }
      })();
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [topWarmKey]);

  useEffect(() => {
    if (!selectedThreadId) {
      detailAbortRef.current?.abort();
      loadedTurnsThreadIdRef.current = null;
      setThreadLoading(false);
      setLoadingMoreTurns(false);
      setHasMoreTurns(false);
      setTotalTurns(undefined);
      setActiveThread(null);
      setActiveProject(null);
      setTurns([]);
      setHandoffs([]);
      return;
    }
    if (loadedTurnsThreadIdRef.current !== selectedThreadId) {
      const cached = threadDetailCacheRef.current.get(selectedThreadId);
      if (cached) {
        loadedTurnsThreadIdRef.current = selectedThreadId;
        setThreadLoading(false);
        setLoadingMoreTurns(false);
        setHasMoreTurns(Boolean(cached.hasMoreTurns));
        setTotalTurns(cached.totalTurns ?? cached.turns.length);
        setActiveThread(cached.thread);
        setActiveProject(cached.project);
        setTurns(cached.turns);
        setHandoffs(cached.handoffs);
        setSessionLinks(cached.links);
      } else {
        setThreadLoading(true);
        setTurns([]);
        setHasMoreTurns(false);
        setTotalTurns(undefined);
      }
    }
    void loadThreadDetail(selectedThreadId).catch(() => {
      if (selectedThreadIdRef.current === selectedThreadId) setThreadLoading(false);
    });
  }, [selectedThreadId, loadThreadDetail]);

  // iOS Safari / mobile wake-up: backfill missed SSE updates and recycle dropped sockets on foreground return
  useEffect(() => {
    let lastSync = 0;
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const sleptMs = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      syncOnResume(sleptMs >= 15_000 || !eventsRef.current || eventsRef.current.readyState !== eventsRef.current.OPEN);
    };
    const onOnline = () => syncOnResume(true);
    const onPageshow = (e: PageTransitionEvent) => syncOnResume(Boolean(e.persisted));
    const syncOnResume = (recycleStreams: boolean) => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastSync < 1500) return;
      lastSync = now;
      if (recycleStreams) {
        setStreamReconnectKey((k) => k + 1);
      }
      void api
        .listThreads()
        .then((res) => setThreads(sortThreads(res.threads)))
        .catch(() => {});
      if (selectedThreadId) {
        void loadThreadDetail(selectedThreadId).catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", onPageshow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", onPageshow);
    };
  }, [selectedThreadId, loadThreadDetail]);

  // Mac asleep or Tailscale off: keep probing in the background with a growing delay. The first answer clears
  // the banner (api.ts), then everything that went stale while it was away is reloaded.
  const wasDownRef = useRef(false);
  useEffect(() => {
    if (!conn.down) {
      if (wasDownRef.current) {
        wasDownRef.current = false;
        setStreamReconnectKey((k) => k + 1);
        void loadBootstrap().catch(() => {});
        if (selectedThreadId) void loadThreadDetail(selectedThreadId).catch(() => {});
      }
      return;
    }
    wasDownRef.current = true;
    let delay = 2000;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const probe = () => {
      if (stopped) return;
      const next = () => {
        if (stopped) return;
        delay = Math.min(delay * 2, 30_000);
        timer = setTimeout(probe, delay);
      };
      if (document.hidden) return next();
      void api.health().catch(() => {}).finally(next);
    };
    timer = setTimeout(probe, delay);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [conn.down, selectedThreadId, loadBootstrap, loadThreadDetail]);

  useEffect(() => {
    if (!drawerOpen || !activeProject?.id) return;
    if (drawerTab === "diff") {
      void refreshGit(activeProject.id, activeThread?.id);
    } else if (drawerTab === "env") {
      void refreshEnv(activeProject.id);
    }
  }, [drawerOpen, drawerTab, activeProject?.id, activeThread?.id, refreshGit, refreshEnv]);

  useEffect(() => {
    if (!selectedThreadId) {
      setBandItems([]);
      return;
    }
    setBandItems((prev) => prev.filter((item) => item.threadId === selectedThreadId));
    const es = new EventSource(`/api/threads/${selectedThreadId}/stream`);
    // Like the global stream: the browser retries a dropped connection itself but gives up after a refused answer
    // (a 403 right after wake). A closed stream is recreated with a growing delay, and whatever it missed is reloaded.
    let streamRetryTimer: ReturnType<typeof setTimeout> | null = null;
    es.onopen = () => {
      threadStreamRetryRef.current = 0;
      if (threadStreamStaleRef.current) {
        threadStreamStaleRef.current = false;
        void loadThreadDetail(selectedThreadId).catch(() => {});
      }
    };
    es.onerror = () => {
      threadStreamStaleRef.current = true;
      if (es.readyState !== es.CLOSED || streamRetryTimer) return;
      void api.getSettings().catch(() => {});
      const delay = Math.min(1000 * 2 ** threadStreamRetryRef.current, 30_000);
      threadStreamRetryRef.current += 1;
      streamRetryTimer = setTimeout(() => setThreadStreamKey((k) => k + 1), delay);
    };

    // Batch streaming delta / thinking_delta chunks at ~15fps (65ms) to cut full-tree markdown re-renders by ~75%
    const pendingDeltas = new Map<string, string>();
    const pendingThinking = new Map<string, string>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let missingTurnSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleMissingTurnSync = () => {
      if (missingTurnSyncTimer !== null) return;
      missingTurnSyncTimer = setTimeout(() => {
        missingTurnSyncTimer = null;
        if (selectedThreadIdRef.current === selectedThreadId) {
          void loadThreadDetail(selectedThreadId).catch(() => {});
        }
      }, 250);
    };
    const flushStreamBuffers = () => {
      flushTimer = null;
      if (pendingDeltas.size === 0 && pendingThinking.size === 0) return;
      const dSnap = new Map(pendingDeltas);
      const tSnap = new Map(pendingThinking);
      pendingDeltas.clear();
      pendingThinking.clear();
      let hadMissingTurn = false;
      setTurns((prev) => {
        const matched = new Set<string>();
        const next = prev.map((t) => {
          const d = dSnap.get(t.id);
          const th = tSnap.get(t.id);
          if (!d && !th) return t;
          matched.add(t.id);
          return {
            ...t,
            response: d ? t.response + d : t.response,
            thinking_text: th ? (t.thinking_text || "") + th : t.thinking_text,
          };
        });
        for (const id of dSnap.keys()) {
          if (!matched.has(id)) hadMissingTurn = true;
        }
        for (const id of tSnap.keys()) {
          if (!matched.has(id)) hadMissingTurn = true;
        }
        return next;
      });
      if (hadMissingTurn) scheduleMissingTurnSync();
    };
    const scheduleFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(flushStreamBuffers, 65);
    };

    es.addEventListener("turn_start", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { turn: TurnRecord };
      if (inFlightSseTurnsRef.current?.threadId === selectedThreadId) {
        inFlightSseTurnsRef.current.ids.add(data.turn.id);
      }
      setTurns((prev) => upsertTurn(prev, data.turn, "start"));
    });

    es.addEventListener("delta", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { turnId: string; text: string };
      pendingDeltas.set(data.turnId, (pendingDeltas.get(data.turnId) || "") + data.text);
      scheduleFlush();
    });

    es.addEventListener("thinking_delta", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { turnId: string; text: string };
      pendingThinking.set(data.turnId, (pendingThinking.get(data.turnId) || "") + data.text);
      scheduleFlush();
    });

    es.addEventListener("permission_request", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { request: PermissionRequestItem };
      setPendingPermissions((prev) =>
        prev.some((p) => p.id === data.request.id) ? prev : [...prev, data.request]
      );
    });

    es.addEventListener("permission_resolved", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { requestId: string };
      setPendingPermissions((prev) => prev.filter((p) => p.id !== data.requestId));
    });

    es.addEventListener("tool", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { turnId: string; tool: ToolEventItem };
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== data.turnId) return t;
          let list: ToolEventItem[] = [];
          try {
            list = JSON.parse(t.tool_events_json);
          } catch {
            list = [];
          }
          const idx = list.findIndex((x) => x.id === data.tool.id);
          const nextList = idx >= 0 ? list.map((x, i) => (i === idx ? data.tool : x)) : [...list, data.tool];
          return { ...t, tool_events_json: JSON.stringify(nextList) };
        })
      );

      // Update agent-band only for currently running tools (avoid spamming 0-second finished reads)
      const bandId = `tool:${data.turnId}:${data.tool.id}`;
      setBandItems((prev) => {
        const now = Date.now();
        const idx = prev.findIndex((x) => x.id === bandId);
        if (data.tool.status !== "running") {
          if (idx === -1) return prev;
          const elapsed = now - prev[idx].startedAt;
          // Only linger finished items that actually took >= 3s
          if (elapsed < 3000) return prev.filter((_, i) => i !== idx);
          return prev.map((x, i) =>
            i === idx ? { ...x, label: data.tool.summary, status: data.tool.status, finishedAt: x.finishedAt ?? now } : x
          );
        }
        if (idx >= 0) {
          return prev.map((x, i) => (i === idx ? { ...x, label: data.tool.summary, status: "running" } : x));
        }
        return [
          ...prev.filter(
            (x) => x.threadId === selectedThreadId && (x.status === "running" || (x.finishedAt && now - x.finishedAt < 10_000))
          ),
          {
            id: bandId,
            threadId: selectedThreadId,
            label: data.tool.summary,
            startedAt: now,
            status: "running",
          },
        ];
      });
    });

    es.addEventListener("turn_done", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { turn: TurnRecord };
      pendingDeltas.delete(data.turn.id);
      pendingThinking.delete(data.turn.id);
      if (inFlightSseTurnsRef.current?.threadId === selectedThreadId) {
        inFlightSseTurnsRef.current.ids.add(data.turn.id);
      }
      setTurns((prev) => upsertTurn(prev, data.turn, "done"));
      // Clear finished turn's short tools from agent-band
      const now = Date.now();
      setBandItems((prev) =>
        prev
          .filter((item) => !item.id.startsWith(`tool:${data.turn.id}:`) || now - item.startedAt >= 3000)
          .map((item) =>
            item.id.startsWith(`tool:${data.turn.id}:`) && item.status === "running"
              ? { ...item, status: data.turn.status === "error" ? "error" : "done", finishedAt: now }
              : item
          )
      );
      if (drawerOpenRef.current) {
        if (drawerTabRef.current === "diff") void refreshGitRef.current();
        else if (drawerTabRef.current === "env") void refreshEnvRef.current();
      }
    });

    es.addEventListener("handoff", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { handoff: HandoffRecord };
      setHandoffs((prev) => [...prev, data.handoff]);
    });

    es.addEventListener("session_link", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { link: SessionLink };
      // An existing line can change (a queued send becomes delivered).
      setSessionLinks((prev) =>
        prev.some((l) => l.id === data.link.id)
          ? prev.map((l) => (l.id === data.link.id ? data.link : l))
          : [...prev, data.link]
      );
    });

    es.addEventListener("thread_updated", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { thread: ThreadRecord };
      setActiveThread((prev) =>
        prev?.id === data.thread.id ? { ...data.thread, running: prev.running, partnerRunning: prev.partnerRunning, compacting: prev.compacting } : prev
      );
      setThreads((prev) =>
        sortThreads(
          prev.map((t) =>
            t.id === data.thread.id
              ? { ...data.thread, running: t.running, partnerRunning: t.partnerRunning, queued: t.queued, compacting: t.compacting }
              : t
          )
        )
      );
    });

    es.addEventListener("interruption", (ev) => {
      window.dispatchEvent(new CustomEvent("bridge:interruption", { detail: JSON.parse((ev as MessageEvent).data) }));
    });

    es.addEventListener("surface_upsert", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        surface: SurfaceBlockRecord;
      };
      const upsertList = (list: SurfaceBlockRecord[]) => {
        if (data.surface.status !== "active") {
          return list.filter((s) => s.surface_id !== data.surface.surface_id);
        }
        return list.some((s) => s.surface_id === data.surface.surface_id)
          ? list.map((s) => (s.surface_id === data.surface.surface_id ? data.surface : s))
          : [...list, data.surface];
      };
      if (data.threadId === selectedThreadId) {
        setSurfaces((prev) => upsertList(prev));
      }
      const cached = threadDetailCacheRef.current.get(data.threadId);
      if (cached) {
        cached.surfaces = upsertList(cached.surfaces ?? []);
      }
    });

    es.addEventListener("surface_removed", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        surfaceId: string;
      };
      if (data.threadId === selectedThreadId) {
        setSurfaces((prev) => prev.filter((s) => s.surface_id !== data.surfaceId));
      }
      const cached = threadDetailCacheRef.current.get(data.threadId);
      if (cached) {
        cached.surfaces = (cached.surfaces ?? []).filter((s) => s.surface_id !== data.surfaceId);
      }
    });

    es.addEventListener("watchdog_alert", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        alert: WatchdogAlert | null;
      };
      if (data.threadId === selectedThreadId) {
        setWatchdogAlert(data.alert);
      }
    });

    es.addEventListener("diagnostics", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        report: DiagnosticsReport | null;
      };
      if (data.threadId === selectedThreadId) {
        setDiagnostics(data.report);
      }
    });

    es.addEventListener("compact_state", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        compacting: CompactingInfo | null;
      };
      if (data.threadId === selectedThreadId) {
        setActiveThread((prev) => (prev?.id === data.threadId ? { ...prev, compacting: data.compacting } : prev));
      }
      setThreads((prev) =>
        prev.map((t) => (t.id === data.threadId ? { ...t, compacting: data.compacting } : t))
      );
      const cached = threadDetailCacheRef.current.get(data.threadId);
      if (cached) {
        cached.thread = { ...cached.thread, compacting: data.compacting };
      }
    });

    es.addEventListener("partner_state", (ev) => {
      const { threadId, running: works } = JSON.parse((ev as MessageEvent).data) as { threadId: string; running: boolean };
      const mark = (th: ThreadRecord) => (th.id === threadId ? { ...th, partnerRunning: works } : th);
      setActiveThread((prev) => prev && mark(prev));
      setThreads((prev) => prev.map(mark));
      // "Stopping..." of a run in which only the second agent worked.
      if (!works && threadId === selectedThreadId && !wasRunningRef.current) setRunStage("");
    });

    es.addEventListener("run_state", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as {
        threadId: string;
        running: boolean;
        round?: number;
        stage?: string;
      };
      if (data.threadId === selectedThreadId) {
        // Desktop notifications come from the server "notify" event (settings: notifications)
        wasRunningRef.current = data.running;
        setRunning(data.running);
        if (!data.running) {
          setRunStage("");
          setBandItems((prev) => prev.filter((item) => item.threadId !== data.threadId || item.status !== "running"));
        } else if (data.stage === "verifier") {
          const r = data.round ? tr(`라운드 ${data.round} `, `Round ${data.round} `) : "";
          setRunStage(tr(`${r}교차 검증 중`, `${r}Cross-verifying`));
        } else {
          setRunStage("");
        }
      }
      setThreads((prev) => prev.map((t) => (t.id === data.threadId ? { ...t, running: data.running } : t)));
    });

    return () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        if (selectedThreadIdRef.current === selectedThreadId) {
          flushStreamBuffers();
        }
      }
      if (missingTurnSyncTimer !== null) clearTimeout(missingTurnSyncTimer);
      if (streamRetryTimer !== null) clearTimeout(streamRetryTimer);
      es.close();
      setPendingPermissions([]);
    };
  }, [selectedThreadId, streamReconnectKey, threadStreamKey, loadThreadDetail]);

  // Track client-side run start timestamps as fallback when server runStartedAt is absent
  useEffect(() => {
    const map = runStartByThreadRef.current;
    const activeIds = new Set<string>();
    const now = Date.now();
    for (const th of threads) {
      if (th.running || th.waitingApproval) {
        activeIds.add(th.id);
        if (!map.has(th.id)) {
          const parsed = th.runStartedAt ? Date.parse(th.runStartedAt) : Date.parse(th.updated_at);
          map.set(th.id, Number.isNaN(parsed) ? now : parsed);
        }
      }
    }
    for (const id of Array.from(map.keys())) {
      if (!activeIds.has(id)) map.delete(id);
    }
  }, [threads]);

  // Combine active background threads with live tool events in agent-band
  const concurrentRuns = useMemo(() => {
    const ids = new Set<string>();
    for (const t of threads) if (t.running) ids.add(t.id);
    for (const id of health?.activeThreadIds ?? []) ids.add(id);
    return ids.size;
  }, [threads, health?.activeThreadIds]);

  const mergedBandItems = useMemo(
    () =>
      buildAgentBandItems({
        threads,
        projects,
        selectedThreadId,
        activeRunning: running,
        currentTools: bandItems,
        runStartByThread: runStartByThreadRef.current,
      }),
    [threads, projects, selectedThreadId, running, bandItems]
  );

  // Latest context size, cumulative output tokens & idle >60m + context >300k nudge
  const { latestContextTokens, exactContextUsed, totalOutTokens, idleNudge: idleNudgeNow } = useMemo(() => {
    let outSum = 0;
    let lastContext = 0;
    let isExact = false;
    for (const turn of turns) {
      if (turn.role === "system" && (turn.prompt === "/clear" || turn.prompt === "/compact")) {
        if (turn.prompt === "/clear") outSum = 0;
        lastContext = 0;
        isExact = false;
        continue;
      }
      const u = parseUsage(turn.usage_json);
      if (u) {
        outSum += u.output_tokens || 0;
        // The second agent of a pair has a context of its own.
        if (turn.role === "verifier") continue;
        if (u.context_used && u.context_used > 0) {
          lastContext = u.context_used;
          isExact = true;
        } else {
          const ctx = (u.input_tokens || 0) + (u.cache_read_tokens || 0);
          if (ctx > 0) {
            lastContext = ctx;
            isExact = false;
          }
        }
      }
    }
    const lastTurn = turns[turns.length - 1];
    const lastTs = lastTurn ? Date.parse(lastTurn.created_at) : 0;
    const idleMinutes = lastTs ? Math.floor((Date.now() - lastTs) / 60_000) : 0;
    return {
      latestContextTokens: lastContext,
      exactContextUsed: isExact,
      totalOutTokens: outSum,
      idleNudge: {
        show: !running && idleMinutes >= 60 && lastContext >= 300_000,
        contextTokens: lastContext,
        idleMinutes,
      },
    };
  }, [turns, running]);
  // The turns change with every piece of streamed text; what is shown here does not. Kept the same object so that the
  // composer is not drawn again 15 times a second.
  const idleNudge = useSameWhenEqual(idleNudgeNow);

  const handleSelectThread = (id: string) => {
    const alreadySelected = selectedThreadIdRef.current === id;
    const cachedDetail = threadDetailCacheRef.current.get(id);
    const cachedThread = threads.find((th) => th.id === id) ?? cachedDetail?.thread;
    const cachedProject =
      (cachedThread ? projects.find((p) => p.id === cachedThread.project_id) : undefined) ??
      cachedDetail?.project;
    if (cachedThread && activeThread?.id !== id) {
      setActiveThread(cachedThread);
      if (cachedProject) setActiveProject(cachedProject);
      setRunning(Boolean(cachedThread.running));
      wasRunningRef.current = Boolean(cachedThread.running);
      setRunStage("");
    } else if (!cachedThread && activeThread?.id !== id) {
      // Clear stale activeThread while an uncached thread detail is loading so composer cannot send to the old session.
      setActiveThread(null);
      setRunning(false);
      wasRunningRef.current = false;
      setRunStage("");
    }
    if (!alreadySelected) {
      if (cachedDetail) {
        // Move to MRU position and hydrate synchronously in 0ms
        threadDetailCacheRef.current.delete(id);
        threadDetailCacheRef.current.set(id, cachedDetail);
        loadedTurnsThreadIdRef.current = id;
        setThreadLoading(false);
        setTurns(cachedDetail.turns);
        setHandoffs(cachedDetail.handoffs);
        setSessionLinks(cachedDetail.links);
        setSurfaces(cachedDetail.surfaces ?? []);
        setWatchdogAlert(null);
        setDiagnostics(null);
      } else {
        loadedTurnsThreadIdRef.current = null;
        setThreadLoading(true);
        setTurns([]);
        setHandoffs([]);
        setSessionLinks([]);
        setSurfaces([]);
        setWatchdogAlert(null);
        setDiagnostics(null);
      }
    }
    selectedThreadIdRef.current = id;
    setSelectedThreadId(id);
    setBoardOpen(false);
    setPinRequest((n) => n + 1);
    // Recover immediately if state desynced (selectedThreadId matched but activeThread/turns lagged)
    if (alreadySelected && (activeThread?.id !== id || loadedTurnsThreadIdRef.current !== id)) {
      void loadThreadDetail(id).catch(() => {});
    }
    if (window.innerWidth <= 768 || window.matchMedia("(pointer: coarse)").matches) {
      setSidebarCollapsed(true);
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && activeEl !== document.body) {
        activeEl.blur();
      }
    }
  };

  const handleCreateProject = async (name: string, cwd: string, chosenProvider?: Provider) => {
    const primaryProvider = chosenProvider ?? defaultProvider;
    const verifierPick = pickVerifierProviderFor(primaryProvider, providers);
    const res = await api.createProject({
      name,
      cwd,
      default_mode: verifierPick.hasDistinctInstalled ? "pair" : "single",
      default_provider: primaryProvider,
    });
    // Model, effort, reviewer and permission defaults come from the server settings (Settings, Models)
    const firstIsPair = verifierPick.hasDistinctInstalled && (appSettings?.general.newSessionMode ?? "pair") === "pair";
    const tRes = await api.createThread({
      project_id: res.project.id,
      mode: firstIsPair ? "pair" : "single",
      primary_provider: primaryProvider,
      auto_verify: firstIsPair && (appSettings?.models.autoVerify ?? true),
    });
    setProjects((prev) => [res.project, ...prev.filter((p) => p.id !== res.project.id)]);
    setThreads((prev) => sortThreads([tRes.thread, ...prev]));
    setActiveProject(res.project);
    setActiveThread(tRes.thread);
    handleSelectThread(tRes.thread.id);
  };

  const handleUpdateProject = async (
    id: string,
    patch: { name?: string; group_name?: ProjectGroup; default_provider?: Provider }
  ) => {
    const res = await api.updateProject(id, patch);
    setProjects((prev) => prev.map((p) => (p.id === id ? res.project : p)));
    if (activeProject?.id === id) setActiveProject(res.project);
  };

  /** Asks once more when a worktree holds work that is nowhere else. False: the user kept it. */
  const deleteAsking = async (label: string, remove: (force: boolean) => Promise<unknown>): Promise<boolean> => {
    try {
      await remove(false);
      return true;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409 && err.data.code === "worktree_dirty")) throw err;
      const changedFiles = Number(err.data.changedFiles ?? 0);
      const unmergedCommits = Number(err.data.unmergedCommits ?? 0);
      const partsKo: string[] = [];
      const partsEn: string[] = [];
      if (changedFiles > 0) {
        partsKo.push(`미커밋 변경 파일 ${changedFiles}개`);
        partsEn.push(`${changedFiles} uncommitted file(s)`);
      }
      if (unmergedCommits > 0) {
        partsKo.push(`미병합 커밋 ${unmergedCommits}개`);
        partsEn.push(`${unmergedCommits} unmerged commit(s)`);
      }
      if (err.data.unchecked) {
        partsKo.push("확인하지 못한 변경");
        partsEn.push("changes that could not be checked");
      }
      const detailKo = err.data.unchecked ? `${partsKo.join(", ")}이` : `${partsKo.join(", ")}가`;
      const forceConfirm = window.confirm(
        t(
          `"${label}" 워크트리에 ${detailKo} 있습니다. 강제로 삭제하면 이 변경 사항이 영구 손실됩니다. 그래도 삭제할까요?`,
          `The worktree for "${label}" has ${partsEn.join(", ")}. Force deleting will permanently discard them. Delete anyway?`
        )
      );
      if (!forceConfirm) return false;
      await remove(true);
      return true;
    }
  };

  const handleDeleteProject = async (id: string) => {
    setErrorBanner("");
    try {
      const label = projects.find((p) => p.id === id)?.name ?? id.slice(0, 8);
      if (!(await deleteAsking(label, (force) => api.deleteProject(id, { force })))) return;
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("프로젝트 제거 실패", "Failed to remove project"));
      return;
    }
    setProjects((prev) => prev.filter((p) => p.id !== id));
    const removedIds = new Set(threads.filter((t) => t.project_id === id).map((t) => t.id));
    if (removedIds.size > 0) {
      setDrawerByThread((map) => {
        const nextMap = { ...map };
        for (const tid of removedIds) delete nextMap[tid];
        return nextMap;
      });
    }
    const nextThreads = threads.filter((t) => t.project_id !== id);
    setThreads((prev) => prev.filter((t) => t.project_id !== id));
    if (activeProject?.id === id) {
      const fallback = nextThreads[0];
      if (fallback) {
        handleSelectThread(fallback.id);
      } else {
        selectedThreadIdRef.current = null;
        setSelectedThreadId(null);
        setActiveThread(null);
        setActiveProject(null);
        setTurns([]);
        setHandoffs([]);
      }
    }
  };

  const handleReorderProjects = async (orderedProjectIds: string[]) => {
    const rank = new Map<string, number>();
    orderedProjectIds.forEach((id, idx) => rank.set(id, idx));
    setProjects((prev) =>
      sortProjects(prev.map((p) => (rank.has(p.id) ? { ...p, sort_order: rank.get(p.id)! } : p)))
    );
    await api.reorder({ projects: orderedProjectIds }).catch(() => {});
  };

  const handleReorderThreads = async (orderedThreadIds: string[]) => {
    const rank = new Map<string, number>();
    orderedThreadIds.forEach((id, idx) => rank.set(id, idx));
    setThreads((prev) =>
      sortThreads(prev.map((t) => (rank.has(t.id) ? { ...t, sort_order: rank.get(t.id)! } : t)))
    );
    await api.reorder({ threads: orderedThreadIds }).catch(() => {});
  };

  const handleCreateThread = async (projectId: string, preset: ThreadPreset, useWorktree: boolean) => {
    const res = await api.createThread({
      project_id: projectId,
      mode: preset.mode,
      primary_provider: preset.primary_provider,
      primary_model: preset.primary_model,
      primary_effort: preset.primary_effort,
      verifier_provider: preset.verifier_provider,
      verifier_model: preset.verifier_model,
      verifier_effort: preset.verifier_effort,
      auto_verify: preset.auto_verify,
      use_worktree: useWorktree,
    });
    setThreads((prev) => sortThreads([res.thread, ...prev]));
    setActiveThread(res.thread);
    handleSelectThread(res.thread.id);
  };

  const showBotThread = (thread: ThreadRecord) => {
    setThreads((prev) => (prev.some((x) => x.id === thread.id) ? prev : sortThreads([thread, ...prev])));
    setActiveThread(thread);
    const project = projects.find((p) => p.id === thread.project_id);
    if (project) setActiveProject(project);
    handleSelectThread(thread.id);
    if (window.innerWidth <= 768) setBotPanelOpen(false);
  };

  const handleSelectBot = (bot: BotSummary) => {
    const home = threads.find((x) => x.id === bot.home_thread_id && !x.archived);
    if (home) showBotThread(home);
    else void api.openBot(bot.id).then((res) => showBotThread(res.thread)).catch((ex) => setErrorBanner(ex instanceof Error ? ex.message : String(ex)));
  };

  const handleNewBotConversation = async (botId: string) => {
    try {
      showBotThread((await api.newBotConversation(botId)).thread);
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : String(ex));
    }
  };

  const handleCreateFreshFromCurrent = async (customTitle?: string) => {
    if (!activeProject || !activeThread) return;
    if (activeThread.bot_id) return handleNewBotConversation(activeThread.bot_id);
    const res = await api.createThread({
      project_id: activeProject.id,
      title: customTitle?.trim() || undefined,
      mode: activeThread.mode,
      primary_provider: activeThread.primary_provider,
      primary_model: activeThread.primary_model,
      primary_effort: activeThread.primary_effort,
      verifier_provider: activeThread.verifier_provider,
      verifier_model: activeThread.verifier_model,
      verifier_effort: activeThread.verifier_effort,
      auto_verify: Boolean(activeThread.auto_verify),
      allow_tests: Boolean(activeThread.allow_tests),
      claude_perm_mode: activeThread.claude_perm_mode,
    });
    setThreads((prev) => sortThreads([res.thread, ...prev]));
    setActiveThread(res.thread);
    handleSelectThread(res.thread.id);
  };

  const handleRenameThread = async (id: string, title: string) => {
    const res = await api.updateThread(id, { title });
    setThreads((prev) => sortThreads(prev.map((t) => (t.id === id ? res.thread : t))));
    if (activeThread?.id === id) setActiveThread(res.thread);
  };

  const handleTogglePin = async (id: string, nextPinned: boolean) => {
    const res = await api.updateThread(id, { pinned: nextPinned });
    setThreads((prev) => sortThreads(prev.map((t) => (t.id === id ? res.thread : t))));
    if (activeThread?.id === id) setActiveThread(res.thread);
  };

  const handleToggleArchive = async (id: string, nextArchived: boolean) => {
    const res = await api.updateThread(id, { archived: nextArchived });
    setThreads((prev) => sortThreads(prev.map((t) => (t.id === id ? res.thread : t))));
    if (selectedThreadIdRef.current === id) {
      setActiveThread(res.thread);
      if (nextArchived) {
        const nextActive = threads.find((t) => t.id !== id && !t.archived);
        if (nextActive) handleSelectThread(nextActive.id);
      }
    }
  };

  const handleResolvePermission = async (requestId: string, optionId: string | null) => {
    if (!activeThread) return;
    setPendingPermissions((prev) => prev.filter((p) => p.id !== requestId));
    try {
      await api.resolvePermission(activeThread.id, requestId, optionId);
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("승인 응답 전송 실패", "Failed to send approval response"));
    }
  };

  const handleDeleteThread = async (id: string) => {
    const target = threads.find((th) => th.id === id) ?? (activeThread?.id === id ? activeThread : null);
    const label = target?.title?.trim() || id.slice(0, 8);
    const firstMsg = target?.worktree_path
      ? t(
          `"${label}" 세션을 삭제할까요? 대화 기록과 연결된 워크트리가 함께 제거됩니다.`,
          `Delete session "${label}"? Conversation history and its worktree will be removed.`
        )
      : t(
          `"${label}" 세션을 삭제할까요? 삭제한 대화 기록은 되돌릴 수 없습니다.`,
          `Delete session "${label}"? Deleted conversation history cannot be undone.`
        );
    if (!window.confirm(firstMsg)) return;

    setErrorBanner("");
    try {
      if (!(await deleteAsking(label, (force) => api.deleteThread(id, { force })))) return;
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("세션 삭제 실패", "Failed to delete session"));
      return;
    }

    threadDetailCacheRef.current.delete(id);
    setDrawerByThread((map) => {
      if (!(id in map)) return map;
      const nextMap = { ...map };
      delete nextMap[id];
      return nextMap;
    });
    const remaining = threads.filter((th) => th.id !== id);
    setThreads((prev) => prev.filter((th) => th.id !== id));
    if (selectedThreadIdRef.current === id) {
      const next = remaining.find((th) => !th.archived) ?? remaining[0];
      if (next) {
        handleSelectThread(next.id);
      } else {
        selectedThreadIdRef.current = null;
        setSelectedThreadId(null);
        setActiveThread(null);
        setTurns([]);
        setHandoffs([]);
      }
    }
  };

  const handleUpdateThread = async (patch: Parameters<typeof api.updateThread>[1]) => {
    if (!activeThread) return;
    const targetId = activeThread.id;
    setErrorBanner("");
    try {
      const res = await api.updateThread(targetId, patch);
      setThreads((prev) => sortThreads(prev.map((th) => (th.id === res.thread.id ? { ...th, ...res.thread } : th))));
      // The answer does not say everything the list knows, such as a compaction under way.
      setActiveThread((prev) => (prev?.id === targetId ? { ...prev, ...res.thread } : prev));
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("설정 변경 실패", "Failed to update settings"));
    }
  };

  const handleSend = async (
    prompt: string,
    target: "primary" | "verifier",
    attachments: string[],
    opts?: { steer?: boolean; interrupt?: boolean; clientMessageId?: string }
  ): Promise<boolean> => {
    if (!activeThread || activeThread.id !== selectedThreadIdRef.current) return false;
    const targetId = activeThread.id;
    setPinRequest((n) => n + 1);
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => {});
    }
    // While this session runs, a plain send goes into its server-side queue: no new concurrent run.
    if (concurrentRuns >= runLimit && !running && !opts?.steer && !opts?.interrupt) {
      setErrorBanner(
        t(
          `동시 실행 세션이 ${runLimit}개 상한에 도달했습니다. 메모리 보호를 위해 불필요한 세션을 마친 뒤 진행을 권장합니다. 상한은 설정의 일반에서 바꿀 수 있습니다.`,
          `Reached ${runLimit} concurrent running sessions. Consider finishing idle sessions first to avoid memory pressure. Change the limit in Settings, General.`
        )
      );
    } else {
      setErrorBanner("");
    }
    if (rewindUndo?.threadId === targetId) {
      setRewindUndo(null);
      setInfoBanner("");
    }
    try {
      const res = await api.sendMessage(targetId, {
        prompt,
        target,
        autoVerify: activeThread.mode === "pair" && Boolean(activeThread.auto_verify),
        attachments: attachments.length > 0 ? attachments : undefined,
        steer: opts?.steer,
        interrupt: opts?.interrupt,
        // The composer keeps this id while a draft that came back after a failed send stays untouched
        clientMessageId: opts?.clientMessageId ?? newClientMessageId(),
      });
      if (res.duplicate && selectedThreadIdRef.current === targetId) {
        setInfoBanner(
          t(
            "앞서 보낸 메시지가 이미 전달되어 있어 다시 보내지 않았습니다.",
            "The earlier send had already arrived, so it was not sent again."
          )
        );
      }
      return true;
    } catch (ex) {
      // An unreachable server has its own banner, and the composer gets the text back
      setErrorBanner(
        ex instanceof NetworkError ? "" : ex instanceof Error ? ex.message : t("메시지 전송 실패", "Failed to send message")
      );
      return false;
    }
  };

  const refreshThreadList = useCallback(() => {
    void api
      .listThreads()
      .then((res) => setThreads(sortThreads(res.threads)))
      .catch(() => {});
  }, []);

  const handleCancelQueued = async (queueId: string) => {
    if (!activeThread) return;
    try {
      await api.cancelQueuedMessage(activeThread.id, queueId);
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("대기 취소 실패", "Failed to remove queued message"));
    }
    refreshThreadList();
  };

  const handleSendQueuedNow = async (queueId: string, mode?: "steer" | "interrupt") => {
    if (!activeThread) return;
    setPinRequest((n) => n + 1);
    try {
      await api.sendQueuedMessageNow(activeThread.id, queueId, mode);
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("대기 메시지 전송 실패", "Failed to send queued message"));
    }
    refreshThreadList();
  };

  const handleRewind = async (turnId: string) => {
    if (!activeThread) return;
    const targetId = activeThread.id;
    setErrorBanner("");
    try {
      const res = await api.rewindThread(targetId, turnId);
      threadDetailCacheRef.current.delete(targetId);
      setThreads((prev) => sortThreads(prev.map((th) => (th.id === res.thread.id ? res.thread : th))));
      if (selectedThreadIdRef.current !== targetId) return;
      setActiveThread(res.thread);
      setTurns(res.turns);
      setHandoffs(res.handoffs);
      setRunning(false);
      setRunStage("");
      setComposerPrefill({ text: res.restoredPrompt, nonce: Date.now() });
      setRewindUndo({
        threadId: targetId,
        undoToken: res.undoToken,
        removedCount: res.removedCount,
      });
      setInfoBanner(
        t(
          "이 시점으로 대화를 되돌렸습니다. 원문을 입력창에 복원했습니다.",
          "Rewound conversation to this point. Original prompt restored in the input box."
        )
      );
    } catch (ex) {
      if (selectedThreadIdRef.current === targetId) {
        setErrorBanner(ex instanceof Error ? ex.message : t("메시지 되돌리기 실패", "Failed to rewind conversation"));
      }
    }
  };

  const handleUndoRewind = async () => {
    if (!activeThread || !rewindUndo || rewindUndo.threadId !== activeThread.id) return;
    const targetId = activeThread.id;
    setErrorBanner("");
    try {
      const res = await api.undoRewindThread(targetId, rewindUndo.undoToken);
      threadDetailCacheRef.current.delete(targetId);
      setThreads((prev) => sortThreads(prev.map((th) => (th.id === res.thread.id ? res.thread : th))));
      if (selectedThreadIdRef.current !== targetId) return;
      setActiveThread(res.thread);
      setTurns(res.turns);
      setHandoffs(res.handoffs);
      setRewindUndo(null);
      setInfoBanner(t("되돌리기를 취소해 원래 대화를 복원했습니다.", "Undid rewind and restored the original conversation."));
    } catch (ex) {
      if (selectedThreadIdRef.current === targetId) {
        setErrorBanner(ex instanceof Error ? ex.message : t("되돌리기 취소 실패", "Failed to undo rewind"));
      }
    }
  };

  const handleSlashAction = (action: SlashAction) => {
    setErrorBanner("");
    if (action.type === "go") {
      const q = action.query.trim();
      if (!q) {
        setGoPalette({ open: true, query: "" });
        return;
      }
      const matches = rankGoThreads(q, threads, projects, 15);
      if (
        matches.length === 1 ||
        (matches.length > 1 && matches[0].score < matches[1].score && matches[0].score <= 3)
      ) {
        handleSelectThread(matches[0].thread.id);
      } else {
        setGoPalette({ open: true, query: q });
      }
      return;
    }

    if (action.type === "aside") {
      if (!activeThread) return;
      const asked: AsideState = { threadId: activeThread.id, question: action.question };
      if (!action.question) {
        setInfoBanner(t("/btw 뒤에 물어볼 말을 적어 주세요. 예: /btw 어디까지 됐어?", "Write your question after /btw, such as: /btw how far are you?"));
        return;
      }
      setAside(asked);
      asideRequest.current?.abort();
      const request = (asideRequest.current = new AbortController());
      void api
        .askAside(asked.threadId, asked.question, request.signal)
        .then((r) => ({ ...asked, answer: r.answer }), (err) => ({ ...asked, error: err instanceof Error ? err.message : String(err) }))
        // Closed or replaced by another one meanwhile.
        .then((next) => setAside((cur) => (cur === asked ? next : cur)));
      return;
    }

    if (action.type === "compact") {
      if (!activeThread) return;
      const targetId = activeThread.id;
      const optimistic: CompactingInfo = { reason: "manual", startedAt: new Date().toISOString() };
      setActiveThread((prev) => (prev?.id === targetId ? { ...prev, compacting: optimistic } : prev));
      setThreads((prev) => prev.map((th) => (th.id === targetId ? { ...th, compacting: optimistic } : th)));
      setInfoBanner(t("세션 문맥을 압축하는 중입니다...", "Compacting session context..."));
      void api
        .compactSession(targetId, { role: "primary", focus: action.focus })
        .then((res) => {
          setInfoBanner(res.message);
        })
        .catch((ex) => {
          setInfoBanner("");
          setErrorBanner(ex instanceof Error ? ex.message : t("문맥 압축 실패", "Failed to compact context"));
        })
        .finally(() => {
          setActiveThread((prev) => (prev?.id === targetId ? { ...prev, compacting: null } : prev));
          setThreads((prev) => prev.map((th) => (th.id === targetId ? { ...th, compacting: null } : th)));
        });
      return;
    }

    if (action.type === "clear") {
      void handleResetSession("both")
        .then(() => {
          setInfoBanner(
            t(
              "세션 문맥을 초기화했습니다. 다음 메시지부터 새 대화로 시작합니다.",
              "Session context cleared. The next message will start a fresh conversation."
            )
          );
        })
        .catch((ex) => {
          setErrorBanner(ex instanceof Error ? ex.message : t("세션 초기화 실패", "Failed to clear session"));
        });
      return;
    }

    if (action.type === "model") {
      const q = action.query.trim().toLowerCase();
      for (const p of providers) {
        if (!p.installed) continue;
        const found = p.models.find(
          (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)
        );
        if (found) {
          void handleUpdateThread({ primary_provider: p.id, primary_model: found.id }).then(() => {
            setInfoBanner(t(`모델을 ${found.label}(으)로 변경했습니다.`, `Switched model to ${found.label}.`));
          });
          return;
        }
        if (p.id === q || (q === "neon" && p.id === "agy")) {
          const first = p.models.find((m) => m.id === startModel(p.id, providers, appSettings)) ?? p.models[0];
          if (first) {
            void handleUpdateThread({ primary_provider: p.id, primary_model: first.id }).then(() => {
              setInfoBanner(t(`모델을 ${first.label}(으)로 변경했습니다.`, `Switched model to ${first.label}.`));
            });
            return;
          }
        }
      }
      setErrorBanner(t(`일치하는 모델을 찾지 못했습니다: ${action.query}`, `No matching model found: ${action.query}`));
      return;
    }

    if (action.type === "effort") {
      const norm = action.level.trim().toLowerCase();
      const mapped = norm === "med" ? "medium" : norm;
      if (mapped !== "low" && mapped !== "medium" && mapped !== "high" && mapped !== "xhigh" && mapped !== "max") {
        setErrorBanner(
          t(
            "추론 강도는 low, medium, high, xhigh, max 중 하나를 입력해 주세요 (예: /effort high).",
            "Reasoning effort must be one of low, medium, high, xhigh, or max (e.g. /effort high)."
          )
        );
        return;
      }
      void handleUpdateThread({ primary_effort: mapped }).then(() => {
        setInfoBanner(t(`추론 강도를 ${mapped}(으)로 변경했습니다.`, `Updated reasoning effort to ${mapped}.`));
      });
      return;
    }

    if (action.type === "group") {
      if (!activeProject) return;
      const g = action.group.trim().toLowerCase();
      const aliasMap: Record<string, ProjectGroup> = {
        main: "Main",
        회사: "회사",
        work: "회사",
        개발: "개발",
        dev: "개발",
        학교: "학교",
        school: "학교",
        생활: "생활",
        personal: "생활",
      };
      const matched = aliasMap[g];
      if (!matched) {
        setErrorBanner(
          t(
            "그룹은 Main, 회사, 개발, 학교, 생활 중 하나를 입력해 주세요 (예: /group 회사).",
            "Group must be one of Main, Work, Dev, School, or Personal (e.g. /group Work)."
          )
        );
        return;
      }
      void handleUpdateProject(activeProject.id, { group_name: matched }).then(() => {
        setInfoBanner(
          t(
            `"${activeProject.name}" 프로젝트를 "${groupLabel(matched)}" 그룹으로 이동했습니다.`,
            `Moved "${activeProject.name}" to the "${groupLabel(matched)}" group.`
          )
        );
      });
      return;
    }

    if (action.type === "usage") {
      setInfoBanner(t("사용량 정보를 조회하는 중입니다...", "Fetching usage info..."));
      void api
        .getUsage()
        .then((u) => {
          const geminiParts = u.agyQuota
            .filter((q) => q.group.toLowerCase().includes("gemini"))
            .map((q) => `${q.metric.includes("Weekly") ? t("주간", "Weekly") : t("5시간", "5h")} ${q.remaining}`);
          const tokPart =
            latestContextTokens > 0 || totalOutTokens > 0
              ? t(
                  `현재 세션 입력 ${formatTokenShort(latestContextTokens)}, 출력 ${formatTokenShort(totalOutTokens)} (${turns.length}턴)`,
                  `Session in ${formatTokenShort(latestContextTokens)}, out ${formatTokenShort(totalOutTokens)} (${turns.length} turns)`
                )
              : t("현재 세션 토큰 기록 없음", "No token usage recorded for this session");
          const agyPart =
            geminiParts.length > 0
              ? t(`Gemini 잔여(${geminiParts.join(", ")})`, `Gemini remaining (${geminiParts.join(", ")})`)
              : "";
          const srvPart = t(`서버 ${u.server.rssMB} MB`, `Server ${u.server.rssMB} MB`);
          setInfoBanner([tokPart, agyPart, srvPart].filter(Boolean).join(" | "));
        })
        .catch((ex) => {
          setInfoBanner("");
          setErrorBanner(ex instanceof Error ? ex.message : t("사용량 조회 실패", "Failed to fetch usage"));
        });
      return;
    }

    if (action.type === "status") {
      if (!activeThread || !activeProject) return;
      const parts = [
        t(`프로젝트: ${activeProject.name}`, `Project: ${activeProject.name}`),
        t(
          `주 모델: ${activeThread.primary_provider}/${activeThread.primary_model} (${activeThread.primary_effort})`,
          `Primary: ${activeThread.primary_provider}/${activeThread.primary_model} (${activeThread.primary_effort})`
        ),
        activeThread.mode === "pair"
          ? t(
              `검증기: ${activeThread.verifier_provider}/${activeThread.verifier_model} (${activeThread.verifier_effort}, 자동검증 ${activeThread.auto_verify ? "켜짐" : "꺼짐"})`,
              `Verifier: ${activeThread.verifier_provider}/${activeThread.verifier_model} (${activeThread.verifier_effort}, auto-verify ${activeThread.auto_verify ? "on" : "off"})`
            )
          : t("모드: 단독", "Mode: single"),
        t(
          `세션 ID: ${activeThread.primary_sid ? activeThread.primary_sid.slice(0, 8) : "미시작"}`,
          `Session ID: ${activeThread.primary_sid ? activeThread.primary_sid.slice(0, 8) : "not started"}`
        ),
      ];
      setInfoBanner(parts.join(" | "));
      return;
    }

    if (action.type === "stop") {
      if (!running) {
        setInfoBanner(t("현재 실행 중인 작업이 없습니다.", "No task is currently running."));
        return;
      }
      void handleAbort().then(() => {
        setInfoBanner(t("실행 중인 작업에 중단 신호를 보냈습니다.", "Sent stop signal to the running task."));
      });
      return;
    }

    if (action.type === "drawer") {
      setDrawerTab(action.tab);
      setDrawerOpen(true);
      if (window.innerWidth < 1180) setSidebarCollapsed(true);
      return;
    }

    if (action.type === "neon") {
      // Without the button too: agy may have been installed since the list of agents was read. The server looks again.
      if (partnerButton || (activeThread?.primary_provider === "claude" && !activeThread.bot_id)) void handlePartner();
      else setInfoBanner(t("Claude 세션에서만 Neon을 옆에 열 수 있습니다.", "Neon opens only beside a Claude session."));
      return;
    }

    if (action.type === "verify") {
      const lastPrimary = [...turns].reverse().find((trItem) => trItem.role === "primary" && trItem.status === "done");
      if (!lastPrimary) {
        setErrorBanner(t("검증할 주 에이전트 응답이 아직 없습니다.", "No primary agent response to verify yet."));
        return;
      }
      void handleHandoff(lastPrimary.id, "verifier");
      return;
    }

    if (action.type === "new") {
      void handleCreateFreshFromCurrent(action.title);
      return;
    }

    if (action.type === "spawn") {
      const projQ = action.projectQuery.trim();
      const promptText = action.prompt.trim();
      if (!projQ || !promptText) {
        setErrorBanner(
          t(
            "형식: /spawn <프로젝트> <지시 내용> (예: /spawn frontend 테스트 돌려줘)",
            "Usage: /spawn <project> <prompt> (e.g. /spawn frontend run tests)"
          )
        );
        return;
      }
      const targetProj = projects
        .map((p) => ({ p, score: scoreGoMatch(projQ, p.name) }))
        .filter((x): x is { p: ProjectRecord; score: number } => x.score !== null)
        .sort((a, b) => a.score - b.score)[0]?.p;
      if (!targetProj) {
        setErrorBanner(t(`일치하는 프로젝트를 찾지 못했습니다: ${projQ}`, `No matching project found: ${projQ}`));
        return;
      }
      void (async () => {
        try {
          const spawnProvider = targetProj.default_provider || defaultProvider;
          const verifierPick = pickVerifierProviderFor(spawnProvider, providers);
          const usePair = targetProj.default_mode === "pair" && verifierPick.hasDistinctInstalled;
          const created = await api.createThread({
            project_id: targetProj.id,
            title: promptText.slice(0, 36),
            mode: usePair ? "pair" : "single",
            primary_provider: spawnProvider,
            auto_verify: usePair && (appSettings?.models.autoVerify ?? true),
          });
          setThreads((prev) => sortThreads([created.thread, ...prev]));
          await api.sendMessage(created.thread.id, {
            prompt: promptText,
            target: "primary",
            autoVerify: created.thread.mode === "pair" && Boolean(created.thread.auto_verify),
          });
          setInfoBanner(
            t(
              `"${targetProj.name}"에 작업 세션을 띄웠습니다. 하단 실행 띠에서 클릭해 이동할 수 있습니다.`,
              `Spawned a session in "${targetProj.name}". Click it in the bottom activity strip to jump there.`
            )
          );
        } catch (ex) {
          setErrorBanner(ex instanceof Error ? ex.message : t("작업 세션 생성 실패", "Failed to spawn session"));
        }
      })();
      return;
    }

    if (action.type === "archive") {
      if (!activeThread) return;
      void handleToggleArchive(activeThread.id, true).then(() => {
        setInfoBanner(t(`"${activeThread.title}" 세션을 아카이브했습니다.`, `Archived "${activeThread.title}".`));
      });
      return;
    }

    if (action.type === "find") {
      setThreadSearchOpen(true);
      return;
    }

    if (action.type === "export") {
      if (!activeThread) return;
      const lines = [`# ${activeThread.title}`, ""];
      for (const turnItem of turns) {
        if (turnItem.role === "system") {
          lines.push("---", "", `_${turnItem.response}_`, "");
        } else if (turnItem.role === "user") {
          lines.push("## User", "", turnItem.prompt, "");
        } else {
          lines.push(`## ${turnItem.provider || "agent"} (${turnItem.model || ""})`, "", turnItem.response, "");
        }
      }
      const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${activeThread.title.replace(/[^\w가-힣-]+/g, "_")}.md`;
      a.click();
      URL.revokeObjectURL(url);
      setInfoBanner(t("현재 대화를 Markdown 파일로 저장했습니다.", "Exported conversation as a Markdown file."));
      return;
    }

    if (action.type === "rename") {
      if (!activeThread) return;
      if (!action.title.trim()) {
        setErrorBanner(
          t("새 제목을 입력해 주세요 (예: /rename 배포 점검).", "Enter a new title (e.g. /rename Release check).")
        );
        return;
      }
      void handleRenameThread(activeThread.id, action.title.trim()).then(() => {
        setInfoBanner(
          t(
            `세션 이름을 "${action.title.trim()}"(으)로 변경했습니다.`,
            `Renamed session to "${action.title.trim()}".`
          )
        );
      });
      return;
    }

    if (action.type === "pin") {
      if (!activeThread) return;
      const next = !activeThread.pinned;
      void handleTogglePin(activeThread.id, next).then(() => {
        setInfoBanner(
          next
            ? t("세션을 상단에 고정했습니다.", "Pinned session to top.")
            : t("세션 고정을 해제했습니다.", "Unpinned session.")
        );
      });
      return;
    }

    if (action.type === "help") {
      setInfoBanner(
        t(
          "명령어: /go, /btw, /compact, /clear, /model, /effort, /group, /usage, /status, /verify, /stop, /spawn, /archive, /find, /export, /files, /browser, /terminal, /diff, /env, /session, /fork, /neon, /new, /rename, /pin (설치된 스킬도 /로 자동완성)",
          "Commands: /go, /btw, /compact, /clear, /model, /effort, /group, /usage, /status, /verify, /stop, /spawn, /archive, /find, /export, /files, /browser, /terminal, /diff, /env, /session, /fork, /neon, /new, /rename, /pin (installed skills also autocomplete with /)"
        )
      );
    }
  };

  const handleHandoff = async (fromTurnId: string, target: "primary" | "verifier") => {
    if (!activeThread) return;
    setErrorBanner("");
    try {
      await api.handoff(activeThread.id, { fromTurnId, target });
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("핸드오프 실패", "Handoff failed"));
    }
  };

  const handleRetry = async (turnId: string) => {
    if (!activeThread) return;
    setErrorBanner("");
    try {
      await api.retryTurn(activeThread.id, turnId);
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("재시도 실패", "Retry failed"));
    }
  };

  const handleAbort = async () => {
    if (!activeThread) return;
    setRunStage(t("중단 요청 중...", "Stopping..."));
    try {
      const res = await api.abort(activeThread.id);
      if (!res.stopped) {
        setRunStage("");
      }
    } catch (ex) {
      setErrorBanner(ex instanceof Error ? ex.message : t("작업 중단 요청에 실패했습니다.", "Failed to stop the running task."));
    }
  };

  /** Puts Neon beside the Claude session, or takes the second agent of a pair away. */
  const handlePartner = async () => {
    if (!activeThread) return;
    const targetId = activeThread.id;
    setErrorBanner("");
    try {
      const { thread } = await api.setNeon(targetId, activeThread.mode !== "pair");
      const mark = (th: ThreadRecord) => (th.id === targetId ? { ...th, ...thread } : th);
      setThreads((prev) => prev.map(mark));
      setActiveThread((prev) => prev && mark(prev));
    } catch (ex) {
      if (ex instanceof ApiError && ex.data.code === "no_agy")
        setErrorBanner(t("agy(Antigravity CLI)를 찾지 못해 Neon을 열 수 없습니다. 설치하고 로그인한 뒤 다시 열어 주세요.", "Neon needs the Antigravity CLI (agy), which was not found on this Mac. Install it, sign in and try again."));
      else setErrorBanner(ex instanceof Error ? ex.message : t("Neon을 열지 못했습니다.", "Could not open Neon."));
    }
  };

  const handleAbortThread = async (threadId: string) => {
    if (activeThread && threadId === activeThread.id) {
      await handleAbort();
      return;
    }
    try {
      await api.abort(threadId);
      setThreads((prev) => prev.map((th) => (th.id === threadId ? { ...th, running: false, partnerRunning: false, waitingApproval: false } : th)));
    } catch (ex) {
      setErrorBanner(
        ex instanceof Error ? ex.message : t("백그라운드 작업 중단 요청에 실패했습니다.", "Failed to stop the background task.")
      );
    }
  };

  // Stable callback proxies so memoized ThreadView and Composer skip re-renders on every 65ms stream tick
  const stableHandlersRef = useRef({
    handleHandoff,
    handleRetry,
    handleRewind,
    handleSelectThread,
    handleSend,
    handleAbort,
    handleAbortThread,
    handleCancelQueued,
    handleSendQueuedNow,
    handleResolvePermission,
    handleSlashAction,
    handleCreateFreshFromCurrent,
    handleUpdateThread,
  });
  stableHandlersRef.current = {
    handleHandoff,
    handleRetry,
    handleRewind,
    handleSelectThread,
    handleSend,
    handleAbort,
    handleAbortThread,
    handleCancelQueued,
    handleSendQueuedNow,
    handleResolvePermission,
    handleSlashAction,
    handleCreateFreshFromCurrent,
    handleUpdateThread,
  };

  const stableOnHandoff = useCallback(
    (fromTurnId: string, target: "primary" | "verifier") => {
      void stableHandlersRef.current.handleHandoff(fromTurnId, target);
    },
    []
  );
  const stableOnRetry = useCallback((turnId: string) => {
    void stableHandlersRef.current.handleRetry(turnId);
  }, []);
  const stableOnRewind = useCallback((turnId: string) => {
    void stableHandlersRef.current.handleRewind(turnId);
  }, []);
  const stableOnSelectThread = useCallback((id: string) => {
    stableHandlersRef.current.handleSelectThread(id);
  }, []);
  const stableOnSend = useCallback(
    (
      prompt: string,
      target: "primary" | "verifier",
      attachments: string[],
      opts?: { steer?: boolean; interrupt?: boolean; clientMessageId?: string }
    ) => stableHandlersRef.current.handleSend(prompt, target, attachments, opts),
    []
  );
  const stableOnAbort = useCallback(() => {
    void stableHandlersRef.current.handleAbort();
  }, []);
  const stableOnAbortThread = useCallback((threadId: string) => {
    void stableHandlersRef.current.handleAbortThread(threadId);
  }, []);
  const stableOnCancelQueued = useCallback((qid: string) => {
    void stableHandlersRef.current.handleCancelQueued(qid);
  }, []);
  const stableOnSendQueuedNow = useCallback((qid: string, mode?: "steer" | "interrupt") => {
    void stableHandlersRef.current.handleSendQueuedNow(qid, mode);
  }, []);
  const stableOnResolvePermission = useCallback((reqId: string, optId: string | null) => {
    void stableHandlersRef.current.handleResolvePermission(reqId, optId);
  }, []);
  const stableOnSlashAction = useCallback((action: SlashAction) => {
    stableHandlersRef.current.handleSlashAction(action);
  }, []);
  const stableOnStartFreshSession = useCallback(() => {
    void stableHandlersRef.current.handleCreateFreshFromCurrent();
  }, []);
  const stableOnUpdateThread = useCallback(
    (patch: Parameters<typeof api.updateThread>[1]) => stableHandlersRef.current.handleUpdateThread(patch),
    []
  );

  const activeQueuedItems = useMemo(
    () => (activeThread ? threads.find((th) => th.id === activeThread.id)?.queued ?? EMPTY_QUEUE : EMPTY_QUEUE),
    [threads, activeThread]
  );

  // What waits for the second agent of a pair stands in its column.
  const [queuedForMain, heldForPartner] = useMemo(() => {
    if (activeThread?.mode !== "pair" || !activeQueuedItems.some((q) => q.target === "verifier")) return [activeQueuedItems, EMPTY_QUEUE];
    return [activeQueuedItems.filter((q) => q.target !== "verifier"), activeQueuedItems.filter((q) => q.target === "verifier")];
  }, [activeQueuedItems, activeThread?.mode]);

  const handleResetSession = async (role: "primary" | "verifier" | "both") => {
    if (!activeThread) return;
    const res = await api.resetSession(activeThread.id, role);
    setActiveThread(res.thread);
    setThreads((prev) => sortThreads(prev.map((t) => (t.id === res.thread.id ? res.thread : t))));
    if (res.clearTurn) {
      const added = res.clearTurn;
      setTurns((prev) => (prev.some((t) => t.id === added.id) ? prev : [...prev, added]));
    }
  };

  const handleForkClaude = async (role: "primary" | "verifier", sourceSid: string) => {
    if (!activeThread) return;
    await api.forkClaude(activeThread.id, role, sourceSid);
    await loadThreadDetail(activeThread.id);
  };

  const topbarTokenLabel =
    latestContextTokens > 0 || totalOutTokens > 0
      ? [
          latestContextTokens > 0
            ? `${exactContextUsed || activeThread?.primary_provider !== "agy" ? t("문맥", "ctx") : t("입력 누적", "in")} ${formatTokenShort(latestContextTokens)}`
            : "",
          totalOutTokens > 0 ? `${t("출력", "out")} ${formatTokenShort(totalOutTokens)}` : "",
        ]
          .filter(Boolean)
          .join(", ")
      : "";

  const partnerRunning = activeThread?.mode === "pair" && Boolean(activeThread.partnerRunning);
  /** What the button for the second agent says. Null: this session can have none. */
  const partnerButton = !activeThread || activeThread.bot_id
    ? null
    : activeThread.mode === "pair"
      ? t(`${PARTNER_NAMES[activeThread.verifier_provider]} 닫기`, `Close ${PARTNER_NAMES[activeThread.verifier_provider]}`)
      : activeThread.primary_provider === "claude" && providers.some((p) => p.id === "agy" && p.installed)
        ? t("Neon 부르기", "Bring in Neon")
        : null;
  const showProjectMeta =
    activeProject && activeThread && (activeProject.name !== activeThread.title || Boolean(activeThread.worktree_branch));

  const handleDrawerWidthChange = useCallback((next: number) => {
    setDrawerWidth(next);
    localStorage.setItem("bridge-drawer-width", String(next));
  }, []);

  const handleSyncPreviewFile = useCallback(
    (next: { path: string; lineHint?: string } | null) => {
      updateThreadDrawer(drawerThreadId, (prev) => {
        if (!next) {
          return prev.previewFile === null ? prev : { ...prev, previewFile: null };
        }
        if (prev.previewFile?.path === next.path && prev.previewFile?.lineHint === next.lineHint) {
          return prev;
        }
        return {
          ...prev,
          previewFile: { ...next, nonce: prev.previewFile?.nonce ?? 0 },
        };
      });
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const handleSyncBrowserUrl = useCallback(
    (url: string | null) => {
      updateThreadDrawer(drawerThreadId, (prev) => {
        if (!url) {
          return prev.browserUrl === null ? prev : { ...prev, browserUrl: null };
        }
        if (prev.browserUrl?.url === url) return prev;
        return {
          ...prev,
          browserUrl: { url, nonce: prev.browserUrl?.nonce ?? 0 },
        };
      });
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const handlePreviewFile = useCallback(
    (filePath: string, lineHint?: string) => {
      updateThreadDrawer(drawerThreadId, (prev) => ({
        ...prev,
        open: true,
        tab: "files",
        inlineArtifact: null,
        previewFile: { path: filePath, lineHint, nonce: Date.now() },
      }));
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const handlePreviewArtifact = useCallback(
    (artifact: Omit<InlineArtifactPayload, "nonce">) => {
      updateThreadDrawer(drawerThreadId, (prev) => ({
        ...prev,
        open: true,
        tab: "files",
        previewFile: null,
        inlineArtifact: { ...artifact, nonce: Date.now() },
      }));
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const handleClearArtifact = useCallback(() => {
    updateThreadDrawer(drawerThreadId, (prev) =>
      prev.inlineArtifact === null ? prev : { ...prev, inlineArtifact: null }
    );
  }, [drawerThreadId, updateThreadDrawer]);

  const handlePreviewUrl = useCallback(
    (url: string) => {
      updateThreadDrawer(drawerThreadId, (prev) => ({
        ...prev,
        open: true,
        tab: "browser",
        browserUrl: { url, nonce: Date.now() },
      }));
    },
    [drawerThreadId, updateThreadDrawer]
  );

  const activeSubagentsNow = useMemo<SubagentSummary[]>(() => {
    const isSubagentTool = (name: string) => name === "invoke_subagent" || name === "Agent" || name === "Task";
    // Only inspect the most recent assistant turns and fast-check string presence before JSON.parse
    let checked = 0;
    for (let i = turns.length - 1; i >= 0 && checked < 8; i--) {
      const turn = turns[i];
      if (turn.role === "user" || !turn.tool_events_json || turn.tool_events_json === "[]") continue;
      checked++;
      if (
        !turn.tool_events_json.includes("invoke_subagent") &&
        !turn.tool_events_json.includes("\"Agent\"") &&
        !turn.tool_events_json.includes("\"Task\"")
      ) {
        continue;
      }
      let tools: ToolEventItem[] = [];
      try {
        tools = JSON.parse(turn.tool_events_json) as ToolEventItem[];
      } catch {
        continue;
      }
      const subTools = tools.filter((tool) => isSubagentTool(tool.name));
      if (subTools.length === 0) continue;
      const turnRunning = turn.status === "running" || (running && i === turns.length - 1);
      return subTools.map((tool) => {
        let role = "";
        let prompt = "";
        if (tool.detail) {
          try {
            const p = JSON.parse(tool.detail) as Record<string, unknown>;
            if (typeof p.Role === "string" && p.Role.trim()) role = p.Role.trim();
            else if (typeof p.subagent_type === "string" && p.subagent_type.trim()) role = p.subagent_type.trim();
            else if (typeof p.TypeName === "string" && p.TypeName.trim()) role = p.TypeName.trim();
            if (typeof p.Prompt === "string") prompt = p.Prompt.trim();
            else if (typeof p.prompt === "string") prompt = p.prompt.trim();
            else if (typeof p.description === "string") prompt = p.description.trim();
          } catch {
            // ignore
          }
        }
        const m = tool.summary.match(/^(?:서브에이전트|Subagent)\(([^)]+)\):\s*(.*)$/i);
        if (!role && m) role = m[1].trim();
        if (!role) {
          const m2 = tool.summary.match(/^(?:서브에이전트|Subagent)\(([^)]+)\)/i);
          role = m2 ? m2[1].trim() : t("하위 에이전트", "Subagent");
        }
        const task = (m?.[2] || prompt || tool.summary).replace(/\s+/g, " ").trim().slice(0, 120);
        const status: "running" | "done" | "error" =
          tool.status === "error"
            ? "error"
            : tool.status === "running" || (tool.name === "invoke_subagent" && turnRunning)
              ? "running"
              : "done";
        return { id: tool.id, role, task, prompt: prompt || undefined, status, toolName: tool.name };
      });
    }
    return activeThread?.subagents ?? [];
  }, [turns, running, activeThread?.subagents, t]);
  const activeSubagents = useSameWhenEqual(activeSubagentsNow);

  const runningSubagentCount = activeSubagents.filter((s) => s.status === "running").length;

  const activeBot = activeThread?.bot_id ? bots.find((b) => b.id === activeThread.bot_id) : undefined;
  // The file and diff drawer takes the same place; closing it brings this back.
  const botPanelShown = Boolean(activeBot) && botPanelOpen && !drawerOpen && !boardOpen;

  const sidebarThreads = useMemo(
    () =>
      threads.map((t) =>
        t.id === selectedThreadId && activeSubagents.length > 0 && (t.running || running)
          ? { ...t, subagents: activeSubagents }
          : t.partnerRunning && !t.running
            ? { ...t, running: true }
            : t
      ),
    [threads, selectedThreadId, activeSubagents, running]
  );

  const detectedUrlsNow = useMemo(() => {
    const found: string[] = [];
    const seen = new Set<string>();
    const re = /https?:\/\/(?:localhost|127\.0\.0\.1|[\w.-]+\.ts\.net)(?::\d+)?(?:\/[^\s)"'`<>]*)?/gi;
    for (let i = turns.length - 1; i >= Math.max(0, turns.length - 12); i--) {
      const txt = `${turns[i].prompt || ""}\n${turns[i].response || ""}`;
      const matches = txt.match(re);
      if (!matches) continue;
      for (const m of matches) {
        const clean = m.replace(/[.,;:!?)]+$/, "");
        if (!seen.has(clean)) {
          seen.add(clean);
          found.push(clean);
        }
        if (found.length >= 4) return found;
      }
    }
    return found;
  }, [turns]);
  const detectedUrls = useSameWhenEqual(detectedUrlsNow);

  const handleShellTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (window.innerWidth > 768 || e.touches.length !== 1 || drawerOpen || drawerMounted || goPalette.open) {
      swipeStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    const targetEl = e.target as HTMLElement | null;
    // Portaled overlays (image lightbox) live outside .app-shell in the DOM but still bubble React touch events here.
    if (!(targetEl instanceof Node) || !e.currentTarget.contains(targetEl)) {
      swipeStartRef.current = null;
      return;
    }
    if (sidebarCollapsed) {
      const standalone =
        window.matchMedia?.("(display-mode: standalone)").matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true;
      if (
        !canStartSidebarSwipe({ x: touch.clientX, viewportWidth: window.innerWidth, standalone }) ||
        targetEl?.closest("input, textarea, select, [contenteditable='true'], .composer-wrap") ||
        isInsideHorizontalScroller(targetEl, e.currentTarget)
      ) {
        swipeStartRef.current = null;
        return;
      }
    }
    const panelW = sidebarAsideRef.current?.offsetWidth || Math.min(window.innerWidth * 0.84, 316);
    const now = performance.now();
    swipeStartRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastT: now,
      vx: 0,
      open: !sidebarCollapsed,
      panelW,
      locked: false,
      aborted: false,
    };
  };

  const handleShellTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const drag = swipeStartRef.current;
    if (!drag || drag.aborted || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (!drag.locked) {
      const axis = classifySwipe(dx, dy);
      if (axis === "pending") return;
      if (axis === "vertical" || (!drag.open && dx <= 0) || (drag.open && dx >= 0)) {
        drag.aborted = true;
        return;
      }
      drag.locked = true;
      if (!drag.open) {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl && activeEl !== document.body) activeEl.blur();
      }
      if (sidebarAsideRef.current) sidebarAsideRef.current.dataset.dragging = "1";
      if (backdropRef.current) backdropRef.current.dataset.dragging = "1";
    }
    const now = performance.now();
    const dt = now - drag.lastT;
    if (dt > 0) {
      drag.vx = 0.65 * ((touch.clientX - drag.lastX) / dt) + 0.35 * drag.vx;
      drag.lastX = touch.clientX;
      drag.lastT = now;
    }
    const progress = drag.open
      ? Math.max(0, Math.min(1, 1 + dx / drag.panelW))
      : Math.max(0, Math.min(1, dx / drag.panelW));
    const tx = -drag.panelW * (1 - progress);
    if (sidebarAsideRef.current) {
      sidebarAsideRef.current.style.transform = `translate3d(${tx}px, 0, 0)`;
    }
    if (backdropRef.current) {
      backdropRef.current.style.opacity = String(progress);
      backdropRef.current.style.pointerEvents = progress > 0.02 ? "auto" : "none";
    }
  };

  const handleShellTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const drag = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!drag || !drag.locked) return;
    const touch = e.changedTouches[0];
    const dx = touch ? touch.clientX - drag.startX : 0;
    const progress = drag.open
      ? Math.max(0, Math.min(1, 1 + dx / drag.panelW))
      : Math.max(0, Math.min(1, dx / drag.panelW));
    const shouldOpen = sidebarOpenAfterSwipe({ wasOpen: drag.open, progress, vx: drag.vx });

    if (sidebarAsideRef.current) {
      delete sidebarAsideRef.current.dataset.dragging;
      sidebarAsideRef.current.style.transform = "";
    }
    if (backdropRef.current) {
      delete backdropRef.current.dataset.dragging;
      backdropRef.current.style.opacity = "";
      backdropRef.current.style.pointerEvents = "";
    }
    setSidebarCollapsed(!shouldOpen);
  };

  const busyBanner = conn.busy ? (
    <div className="error-banner conn-banner" role="status">
      <span>{t("맥이 바빠 새 내용을 불러오지 못했습니다. 되는 대로 이어서 불러옵니다.", "The Mac is busy, so new content is not loaded yet. It continues by itself.")}</span>
    </div>
  ) : null;

  // Shown with or without an open session: an offline Home Screen app opens from cache before anything has loaded
  const connBanner = conn.down ? (
    <div className="error-banner conn-banner" role="status">
      <span>
        {t(
          "Mac에 연결할 수 없습니다. 잠자기 중이거나 Tailscale이 꺼져 있을 수 있습니다.",
          "Cannot reach your Mac. It may be asleep, or Tailscale may be off."
        )}
        {conn.lastOkAt &&
          ` ${t("마지막 연결", "Last connected")} ${new Date(conn.lastOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`}
      </span>
    </div>
  ) : (
    busyBanner
  );

  const contextPct = Math.min(100, Math.round((latestContextTokens / (activeThread?.primary_provider === "agy" ? 1_048_576 : 1_000_000)) * 100));

  // Functions handed to the big memoised parts keep their identity, so those parts are drawn again only when what
  // they show changes, not with every piece of streamed text.
  const sidebarHandlers = useLatestHandlers({
    onWidthChange: handleSidebarWidthChange,
    onSelectBot: handleSelectBot,
    onCreateBot: () => setBotForm({ bot: null }),
    onChangeDefaultProvider: handleChangeDefaultProvider,
    onToggleTheme: () => setThemePref(theme === "dark" ? "light" : "dark"),
    onOpenSettings: () => setSettingsOpen({}),
    onOpenGoPalette: () => setGoPalette({ open: true, query: "" }),
    onSelectThread: handleSelectThread,
    onInspectSubagent: (targetThreadId: string, subagentId: string) => {
      updateThreadDrawer(targetThreadId, (prev) => ({
        ...prev,
        open: true,
        tab: "env",
        focusedSubagentId: subagentId,
      }));
      void refreshEnv();
    },
    onCreateThread: handleCreateThread,
    onRenameThread: handleRenameThread,
    onTogglePin: handleTogglePin,
    onToggleArchive: handleToggleArchive,
    onDeleteThread: handleDeleteThread,
    onCreateProject: handleCreateProject,
    onUpdateProject: handleUpdateProject,
    onDeleteProject: handleDeleteProject,
    onReorderProjects: handleReorderProjects,
    onReorderThreads: handleReorderThreads,
  });
  const threadViewHandlers = useLatestHandlers({
    onLoadAllTurns: () => {
      if (activeThread) void loadThreadDetail(activeThread.id, { full: true }).catch(() => {});
    },
    onSearchCountChange: setSearchMatchCount,
    onSteerWatchdog: (prompt: string) => {
      if (!activeThread) return;
      void api.dismissWatchdogAlert(activeThread.id).catch(() => {});
      setWatchdogAlert(null);
      void handleSend(prompt, "primary", []);
    },
    onAskAgain: (prompt: string) => handleSend(prompt, "primary", []),
    onAbortWatchdog: () => {
      setWatchdogAlert(null);
      void stableOnAbort();
    },
    onDismissWatchdog: () => {
      if (!activeThread) return;
      setWatchdogAlert(null);
      void api.dismissWatchdogAlert(activeThread.id).catch(() => {});
    },
    onSurfaceAction: async (surfaceId: string, req: SurfaceActionRequest) => {
      if (!activeThread) return;
      const res = await api.sendSurfaceAction(activeThread.id, surfaceId, req);
      if (res.dismissed) {
        setSurfaces((prev) => prev.filter((s) => s.surface_id !== surfaceId));
      } else if (res.surface) {
        const updated = res.surface;
        setSurfaces((prev) =>
          prev.some((s) => s.surface_id === updated.surface_id)
            ? prev.map((s) => (s.surface_id === updated.surface_id ? updated : s))
            : [...prev, updated]
        );
      }
    },
  });
  const drawerHandlers = useLatestHandlers({
    onRefreshGit: () => void refreshGit(),
    onRefreshEnv: () => void refreshEnv(),
    onUpdateThread: handleUpdateThread,
    onRenameThread: async (nextTitle: string) => {
      if (!activeThread) return;
      await handleRenameThread(activeThread.id, nextTitle);
    },
    onAutoTitleThread: async () => {
      if (!activeThread) return;
      const res = await api.autoTitleThread(activeThread.id);
      setThreads((prev) => sortThreads(prev.map((th) => (th.id === res.thread.id ? res.thread : th))));
      setActiveThread(res.thread);
    },
    onResetSession: handleResetSession,
    onRunSkill: (prompt: string) => {
      void handleSend(prompt, "primary", []);
    },
    onPrefillPrompt: (prompt: string) => {
      setComposerPrefill({ text: prompt, nonce: Date.now() });
    },
    onRunDiagnostics: async () => {
      if (!activeThread) return;
      const res = await api.runDiagnostics(activeThread.id);
      setDiagnostics(res.diagnostics);
    },
    onCompactSession: async () => {
      if (!activeThread) return;
      const targetId = activeThread.id;
      const optimistic: CompactingInfo = { reason: "manual", startedAt: new Date().toISOString() };
      setActiveThread((prev) => (prev?.id === targetId ? { ...prev, compacting: optimistic } : prev));
      setThreads((prev) => prev.map((th) => (th.id === targetId ? { ...th, compacting: optimistic } : th)));
      try {
        const res = await api.compactSession(targetId, { role: "primary" });
        setInfoBanner(res.message || t("컨텍스트 압축을 요청했습니다.", "Requested context compaction."));
      } finally {
        setActiveThread((prev) => (prev?.id === targetId ? { ...prev, compacting: null } : prev));
        setThreads((prev) => prev.map((th) => (th.id === targetId ? { ...th, compacting: null } : th)));
      }
    },
    onForkClaude: handleForkClaude,
    onClose: () => setDrawerOpen(false),
  });
  const openVoiceSettings = useCallback(() => setSettingsOpen({ tab: "voice" }), []);

  return (
    <div
      ref={shellRef}
      className="app-shell"
      data-side-moved={sideMoved || undefined}
      style={{ "--side-w": `${sidebarWidth}px` } as React.CSSProperties}
      onTouchStart={handleShellTouchStart}
      onTouchMove={handleShellTouchMove}
      onTouchEnd={handleShellTouchEnd}
      onTouchCancel={handleShellTouchEnd}
    >
      <div
        ref={backdropRef}
        className={`mobile-backdrop ${!sidebarCollapsed ? "is-open" : ""}`}
        onClick={() => setSidebarCollapsed(true)}
        aria-hidden="true"
      />
      <Sidebar
        asideRef={sidebarAsideRef}
        collapsed={sidebarCollapsed}
        width={sidebarWidth}
        projects={projects}
        threads={sidebarThreads}
        bots={bots}
        providers={providers}
        defaultProvider={defaultProvider}
        selectedThreadId={selectedThreadId}
        health={health}
        concurrentRuns={concurrentRuns}
        theme={theme}
        runLimit={runLimit}
        worktreeByDefault={appSettings?.general.worktreeByDefault ?? false}
        {...sidebarHandlers}
      />

      <main className="main-area">
        {activeThread && activeProject ? (
          <>
            <header className="topbar">
              <div className="topbar-left">
                <button
                  type="button"
                  className="icon-btn"
                  title={t("사이드바 토글 (Cmd+B)", "Toggle sidebar (Cmd+B)")}
                  onClick={() => setSidebarCollapsed((v) => !v)}
                >
                  <PanelLeft size={15} />
                </button>
                {(running || partnerRunning || pendingPermissions.length > 0 || activeThread.compacting) && (
                  <span
                    className={`dot mobile-status-dot ${
                      pendingPermissions.length > 0 ? "waiting" : activeThread.compacting ? "compacting" : "running"
                    }`}
                  />
                )}
                {topbarEditingTitle ? (
                  <input
                    className="topbar-title-input"
                    value={topbarTitleDraft}
                    onChange={(e) => setTopbarTitleDraft(e.target.value)}
                    onBlur={() => {
                      const next = topbarTitleDraft.trim();
                      setTopbarEditingTitle(false);
                      if (next && next !== activeThread.title) {
                        void handleRenameThread(activeThread.id, next);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        setTopbarEditingTitle(false);
                      }
                    }}
                    autoFocus
                  />
                ) : (
                  <button
                    type="button"
                    className="topbar-title-btn"
                    title={activeBot ? t("봇 설정", "Bot settings") : t("클릭해서 세션 이름 변경", "Click to rename session")}
                    onClick={() => {
                      if (activeBot) {
                        setBotForm({ bot: activeBot });
                        return;
                      }
                      setTopbarTitleDraft(activeThread.title);
                      setTopbarEditingTitle(true);
                    }}
                  >
                    <span className="topbar-title">{activeThread.title}</span>
                    <Pencil size={11} className="topbar-title-edit-icon" />
                  </button>
                )}
                {showProjectMeta && (
                  <span className="topbar-meta">
                    {activeProject.name !== activeThread.title ? activeProject.name : ""}
                    {activeThread.worktree_branch ? ` (${activeThread.worktree_branch})` : ""}
                  </span>
                )}
                {latestContextTokens > 0 && (
                  <button
                    type="button"
                    className="topbar-ctx-btn"
                    title={`${topbarTokenLabel}. ${t("누르면 오른쪽 서랍에서 자세히 봅니다", "Click for details in the right drawer")}`}
                    onClick={() => {
                      setDrawerOpen(true);
                      setDrawerTab("env");
                      void refreshEnv();
                    }}
                  >
                    <span className="topbar-ctx-bar" aria-hidden="true">
                      <span className="topbar-ctx-fill" style={{ width: `${contextPct}%` }} />
                    </span>
                    <span className="topbar-ctx-word">{t("문맥", "Context")}</span>
                    <span>{contextPct}%</span>
                  </button>
                )}
                {runningSubagentCount > 0 && (
                  <button
                    type="button"
                    className="topbar-subagent-btn"
                    title={t("실행 중인 하위 에이전트 보기", "View running subagents")}
                    onClick={() => {
                      setDrawerOpen(true);
                      setDrawerTab("env");
                      void refreshEnv();
                    }}
                  >
                    <span className="dot running" />
                    <span>{t(`하위 에이전트 ${runningSubagentCount}`, `Subagents ${runningSubagentCount}`)}</span>
                  </button>
                )}
              </div>
              <div className="topbar-right">
                {activeBot && (
                  <button
                    type="button"
                    className="icon-btn bot-panel-toggle"
                    aria-expanded={botPanelShown}
                    onClick={() => {
                      if (drawerOpen) setDrawerOpen(false);
                      setBoardOpen(false);
                      setBotPanelOpen(!botPanelShown);
                    }}
                  >
                    {botPanelShown ? <span className="bot-toggle-wide">{t("봇 정보 닫기", "Hide info")}</span> : t("봇 정보", "Bot info")}
                    {botPanelShown && <span className="bot-toggle-phone">{t("대화", "Chat")}</span>}
                  </button>
                )}
                {partnerButton && (
                  <button type="button" className="flat-trigger topbar-desktop-only" onClick={() => void handlePartner()}>
                    {partnerButton}
                  </button>
                )}
                <button
                  type="button"
                  className={`icon-btn topbar-desktop-only ${boardOpen ? "active" : ""}`}
                  onClick={() => setBoardOpen((v) => !v)}
                  title={t("통합 세션 보드 및 예약 작업 (Cmd+Shift+M)", "Session board and schedules (Cmd+Shift+M)")}
                >
                  <LayoutGrid size={14} />
                </button>
                <button
                  type="button"
                  className={`icon-btn topbar-desktop-only ${threadSearchOpen ? "active" : ""}`}
                  onClick={() => setThreadSearchOpen((v) => !v)}
                  title={t("대화 내 검색 (Cmd+F)", "Search in conversation (Cmd+F)")}
                >
                  <Search size={14} />
                </button>
                {/* Phones: the title gets the room, board and search move into one menu, language lives in Settings */}
                <div className="topbar-more">
                  <button
                    type="button"
                    className={`icon-btn ${topbarMoreOpen || boardOpen || threadSearchOpen ? "active" : ""}`}
                    onClick={() => setTopbarMoreOpen((v) => !v)}
                    title={t("더보기", "More")}
                    aria-label={t("더보기", "More")}
                    aria-haspopup="menu"
                    aria-expanded={topbarMoreOpen}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                  {topbarMoreOpen && (
                    <>
                      <button
                        type="button"
                        className="topbar-more-backdrop"
                        aria-label={t("닫기", "Close")}
                        onClick={() => setTopbarMoreOpen(false)}
                      />
                      <div className="topbar-more-menu" role="menu">
                        {partnerButton && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setTopbarMoreOpen(false);
                              void handlePartner();
                            }}
                          >
                            <Columns2 size={15} />
                            <span>{partnerButton}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          role="menuitem"
                          className={boardOpen ? "active" : ""}
                          onClick={() => {
                            setTopbarMoreOpen(false);
                            setBoardOpen((v) => !v);
                          }}
                        >
                          <LayoutGrid size={15} />
                          <span>{t("세션 보드와 예약 작업", "Session board and schedules")}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className={threadSearchOpen ? "active" : ""}
                          onClick={() => {
                            setTopbarMoreOpen(false);
                            setThreadSearchOpen((v) => !v);
                          }}
                        >
                          <Search size={15} />
                          <span>{t("대화 내 검색", "Search in conversation")}</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  className={`icon-btn ${drawerOpen ? "active" : ""}`}
                  onClick={toggleDrawer}
                  title={t("Diff, 환경, 세션 관리 (Cmd+D)", "Diff, environment, and sessions (Cmd+D)")}
                  aria-label={t("오른쪽 서랍", "Right drawer")}
                  aria-expanded={drawerOpen}
                >
                  <PanelRight size={15} />
                </button>
              </div>
            </header>

            {threadSearchOpen && (
              <div className="thread-search-bar">
                <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                <input
                  type="text"
                  autoFocus
                  value={threadSearchQuery}
                  onChange={(e) => {
                    setThreadSearchQuery(e.target.value);
                    setSearchMatchIdx(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setThreadSearchOpen(false);
                      setThreadSearchQuery("");
                    } else if (e.key === "Enter" && searchMatchCount > 0) {
                      e.preventDefault();
                      setSearchMatchIdx((i) =>
                        e.shiftKey
                          ? (i - 1 + searchMatchCount) % searchMatchCount
                          : (i + 1) % searchMatchCount
                      );
                    }
                  }}
                  placeholder={t(
                    "현재 대화에서 텍스트 검색 (Enter 다음, Shift+Enter 이전, Esc 닫기)",
                    "Search in this conversation (Enter next, Shift+Enter prev, Esc close)"
                  )}
                />
                {threadSearchQuery && (
                  <span className="topbar-meta">
                    {searchMatchCount > 0
                      ? `${(searchMatchIdx % searchMatchCount) + 1} / ${searchMatchCount}`
                      : t("0건", "0 matches")}
                  </span>
                )}
                {searchMatchCount > 1 && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("이전 일치 (Shift+Enter)", "Previous match (Shift+Enter)")}
                      onClick={() =>
                        setSearchMatchIdx((i) => (i - 1 + searchMatchCount) % searchMatchCount)
                      }
                    >
                      <ChevronUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("다음 일치 (Enter)", "Next match (Enter)")}
                      onClick={() => setSearchMatchIdx((i) => (i + 1) % searchMatchCount)}
                    >
                      <ChevronDown size={13} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => {
                    setThreadSearchOpen(false);
                    setThreadSearchQuery("");
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {connBanner}

            {errorBanner && !(conn.down && errorBanner === new NetworkError().message) && (
              <div className="error-banner">
                <span>{errorBanner}</span>
                <button type="button" className="icon-btn" onClick={() => setErrorBanner("")}>
                  {t("닫기", "Close")}
                </button>
              </div>
            )}

            {infoBanner && (
              <div className="info-banner">
                <span>{infoBanner}</span>
                <div className="info-banner-actions">
                  {rewindUndo && rewindUndo.threadId === activeThread.id && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => void handleUndoRewind()}
                    >
                      {t("되돌리기 취소", "Undo rewind")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => {
                      setInfoBanner("");
                      setRewindUndo(null);
                    }}
                  >
                    {t("닫기", "Close")}
                  </button>
                </div>
              </div>
            )}

            <div className={`workspace-body${botPanelShown ? " with-bot-panel" : ""}`} data-drawer-moved={drawerMoved || undefined}>
              {boardOpen ? (
                <ChunkErrorBoundary label={t("세션 보드", "Session board")} onClose={() => setBoardOpen(false)}>
                  <Suspense fallback={<div className="empty-state">{t("세션 보드를 불러오는 중...", "Loading session board...")}</div>}>
                    <LazyMissionBoard
                      projects={projects}
                      onSelectThread={(id) => handleSelectThread(id)}
                      onOpenThreadDiff={(id) => {
                        handleSelectThread(id);
                        setDrawerOpen(true);
                        setDrawerTab("diff");
                        void refreshGit(undefined, id);
                      }}
                      onClose={() => setBoardOpen(false)}
                    />
                  </Suspense>
                </ChunkErrorBoundary>
              ) : (
                <section className="chat-column">
                  <ThreadView
                    thread={activeThread}
                    turns={turns}
                    handoffs={handoffs}
                    running={running}
                    partnerRunning={partnerRunning}
                    held={heldForPartner}
                    onCancelHeld={stableOnCancelQueued}
                    onSendHeld={stableOnSendQueuedNow}
                    loading={threadLoading}
                    hasMoreTurns={hasMoreTurns}
                    totalTurns={totalTurns}
                    loadingMoreTurns={loadingMoreTurns}
                    searchQuery={threadSearchOpen ? threadSearchQuery : ""}
                    activeSearchIndex={searchMatchIdx}
                    onHandoff={stableOnHandoff}
                    onRetry={stableOnRetry}
                    onRewind={stableOnRewind}
                    projectCwd={activeThread.worktree_path || activeProject.cwd}
                    onPreviewFile={handlePreviewFile}
                    onPreviewUrl={handlePreviewUrl}
                    onPreviewArtifact={handlePreviewArtifact}
                    sessionLinks={sessionLinks}
                    watchdogAlert={watchdogAlert}
                    surfaces={surfaces}
                    {...threadViewHandlers}
                    pinRequest={pinRequest}
                    threads={threads}
                    onSelectThread={stableOnSelectThread}
                  />
                  {aside && aside.threadId === activeThread.id && <Aside aside={aside} onClose={() => (asideRequest.current?.abort(), setAside(null))} />}
                  <Composer
                    thread={activeThread}
                    work={activeProject.group_name === "회사" || Boolean(activeThread.work)}
                    httpsUrl={health?.remoteHttpsUrl}
                    onOpenVoiceSettings={openVoiceSettings}
                    projectId={activeProject.id}
                    projectName={activeProject.name}
                    providers={providers}
                    running={running}
                    partnerRunning={partnerRunning}
                    runStage={runStage}
                    agentBandItems={mergedBandItems}
                    pendingPermissions={pendingPermissions}
                    concurrentRuns={concurrentRuns}
                    runLimit={runLimit}
                    idleNudge={idleNudge}
                    onSend={stableOnSend}
                    prefillRequest={composerPrefill}
                    onAbort={stableOnAbort}
                    onAbortThread={stableOnAbortThread}
                    queuedItems={queuedForMain}
                    onCancelQueued={stableOnCancelQueued}
                    onSendQueuedNow={stableOnSendQueuedNow}
                    onResolvePermission={stableOnResolvePermission}
                    onSlashAction={stableOnSlashAction}
                    onSelectThread={stableOnSelectThread}
                    onStartFreshSession={stableOnStartFreshSession}
                    onUpdateThread={stableOnUpdateThread}
                  />
                </section>
              )}

              {botPanelShown && activeBot && (
                <ChunkErrorBoundary label={t("봇 정보", "Bot info")} onClose={() => setBotPanelOpen(false)}>
                  <Suspense fallback={<aside className="bot-panel" />}>
                    <LazyBotPanel
                      botId={activeBot.id}
                      threadId={activeThread.id}
                      threads={threads}
                      onSelectThread={(id) => {
                        handleSelectThread(id);
                        if (window.innerWidth <= 768) setBotPanelOpen(false);
                      }}
                      onNewConversation={() => void handleNewBotConversation(activeBot.id)}
                      onEditBot={() => setBotForm({ bot: activeBot })}
                    />
                  </Suspense>
                </ChunkErrorBoundary>
              )}
              {(drawerOpen || drawerMounted) && (
                <RightDrawer
                  key={activeThread.id}
                  mobileVisible={drawerVisualOpen}
                  project={activeProject}
                  thread={activeThread}
                  theme={theme}
                  health={health}
                  git={git}
                  env={envReport}
                  activeTab={drawerTab}
                  onTabChange={setDrawerTab}
                  drawerWidth={drawerWidth}
                  onDrawerWidthChange={handleDrawerWidthChange}
                  previewRequest={previewRequest}
                  artifactRequest={artifactRequest}
                  browserRequest={browserRequest}
                  onPreviewFileChange={handleSyncPreviewFile}
                  onClearArtifact={handleClearArtifact}
                  onBrowserUrlChange={handleSyncBrowserUrl}
                  subagents={activeSubagents}
                  focusedSubagentId={focusedSubagentId}
                  detectedUrls={detectedUrls}
                  diagnostics={diagnostics}
                  {...drawerHandlers}
                />
              )}
            </div>
          </>
        ) : (
          <>
            <header className="topbar">
              <div className="topbar-left">
                <button
                  type="button"
                  className="icon-btn"
                  title={t("사이드바 토글 (Cmd+B)", "Toggle sidebar (Cmd+B)")}
                  onClick={() => setSidebarCollapsed((v) => !v)}
                >
                  <PanelLeft size={15} />
                </button>
                <span className="topbar-title">Bridge</span>
              </div>
            </header>
            {connBanner}
            <div className="empty-state">
              <h2>{t("세션을 선택하거나 새로 만들어 주세요", "Select a session or create a new one")}</h2>
              <div>
                {t(
                  "좌측 프로젝트 옆의 + 버튼으로 단독 또는 페어 세션을 시작할 수 있습니다.",
                  "Click the + button next to a project in the sidebar to start a single or pair session."
                )}
              </div>
              <div className="proj-group-pills" style={{ justifyContent: "center", marginTop: 12, alignItems: "center" }}>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)", marginRight: 4 }}>
                  {t("기본 프로바이더", "Default provider")}
                </span>
                {PROVIDER_CHOICES.map((opt) => {
                  const info = providers.find((p) => p.id === opt.id);
                  const installed = !info || info.installed;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`mini-btn ${defaultProvider === opt.id ? "active" : ""}`}
                      disabled={providers.length > 0 && !installed}
                      title={info ? (info.installed ? info.version : t("미설치", "Not installed")) : opt.label}
                      onClick={() => handleChangeDefaultProvider(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </main>

      {goPalette.open && (
        <ChunkErrorBoundary label={t("빠른 이동", "Go palette")} onClose={() => setGoPalette({ open: false, query: "" })}>
          <Suspense fallback={null}>
            <LazyGoPalette
              open={goPalette.open}
              initialQuery={goPalette.query}
              threads={threads.filter((x) => !x.bot_id || bots.some((b) => b.home_thread_id === x.id))}
              projects={projects}
              selectedThreadId={selectedThreadId}
              onSelect={(id) => handleSelectThread(id)}
              onClose={() => setGoPalette({ open: false, query: "" })}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      <FileContextMenuHost />
      {botForm && projects.length > 0 && (
        <ChunkErrorBoundary label={t("봇 설정", "Bot settings")} onClose={() => setBotForm(null)}>
          <Suspense fallback={null}>
            <LazyBotForm
              // Another bot is another form: nothing typed for one may be saved to the other.
              key={botForm.bot?.id ?? "new"}
              bot={botForm.bot}
              projects={projects}
              providers={providers}
              defaultProvider={defaultProvider}
              defaultProjectId={activeProject?.id ?? projects[0].id}
              onClose={() => setBotForm(null)}
              onSaved={(thread) => {
                setBotForm(null);
                void api.listBots().then((res) => setBots(res.bots)).catch(() => {});
                if (thread) showBotThread(thread);
              }}
              onDeleted={() => {
                const next = threads.find((x) => !x.archived && !x.bot_id);
                setBotForm(null);
                refreshThreadList();
                void api.listBots().then((res) => setBots(res.bots)).catch(() => {});
                if (next) handleSelectThread(next.id);
              }}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      <DeviceRequests />
      {settingsOpen && (
        <SettingsModal
          initialTab={settingsOpen.tab}
          onClose={() => setSettingsOpen(null)}
          onEditBot={(id) => {
            const bot = bots.find((b) => b.id === id);
            if (!bot) return;
            setSettingsOpen(null);
            setBotForm({ bot });
          }}
          themePref={themePref}
          setThemePref={setThemePref}
          providers={providers}
          sidebarWidth={sidebarWidth}
          drawerWidth={drawerWidth}
          resetWidths={() => {
            handleSidebarWidthChange(268);
            handleDrawerWidthChange(480);
          }}
          health={health}
        />
      )}
    </div>
  );
}
