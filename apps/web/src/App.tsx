import {
  Columns2,
  FolderTree,
  GitBranch,
  Minus,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getDesktopPlatform,
  getDesktopRuntime,
  getDesktopWindowControls,
  harborApi,
  harborWs,
  onDesktopNotificationClick,
  sendDesktopNotification,
} from "./api/client";
import { AgentStage } from "./components/AgentStage";
import { CommandPalette } from "./components/CommandPalette";
import { LeftSidebar } from "./components/LeftSidebar";
import { PreviewStage, type PreviewTarget } from "./components/PreviewStage";
import { RightSidebar } from "./components/RightSidebar";
import { SettingsModal } from "./components/SettingsModal";
import type {
  AgentPreset,
  CommandSpec,
  HealthResponse,
  NodeRef,
  Project,
  SessionLocation,
  SessionSummary,
  SshHostEntry,
} from "./generated";
import {
  applyAppearanceToDocument,
  loadAppearanceSettings,
  normalizeAppearance,
  saveAppearanceSettings,
  shortFontLabel,
  type AppearanceSettings,
} from "./utils/appearance";

interface ProjectViewState {
  activeSessionId: string | null;
  secondarySessionId: string | null;
  focusedSessionId: string | null;
  splitMode: boolean;
}

const EMPTY_PROJECT_VIEW: ProjectViewState = {
  activeSessionId: null,
  secondarySessionId: null,
  focusedSessionId: null,
  splitMode: false,
};

type ProjectInitMode = "empty" | "local" | "ssh" | "remote_daemon";
type SessionNodeMode = "local" | "ssh" | "remote_daemon";

function buildNodeRef(mode: SessionNodeMode, sshHost: string, endpoint: string): NodeRef {
  if (mode === "ssh") {
    return { kind: "ssh", ssh_host: sshHost.trim() };
  }
  if (mode === "remote_daemon") {
    return { kind: "remote_daemon", endpoint: endpoint.trim() };
  }
  return { kind: "local" };
}

function sessionTargetSignature(s: SessionSummary | null): string | null {
  if (!s) return null;
  const host =
    s.node.kind === "ssh"
      ? `ssh:${s.node.ssh_host}`
      : s.node.kind === "remote_daemon"
        ? `node:${s.node.endpoint}`
        : "local";
  return `${host}::${s.root_path}`;
}

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  // Four-pane visibility & widths
  const [showLeft, setShowLeft] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [showRight, setShowRight] = useState(true);
  const [leftWidth, setLeftWidth] = useState(255);
  const [previewWidth, setPreviewWidth] = useState(480);
  const [rightWidth, setRightWidth] = useState(280);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

  const leftWrapRef = useRef<HTMLDivElement | null>(null);
  const previewWrapRef = useRef<HTMLDivElement | null>(null);
  const rightWrapRef = useRef<HTMLDivElement | null>(null);

  // Per-project TUI session view memory (active tab, split mode, focused target)
  const [projectViews, setProjectViews] = useState<Record<string, ProjectViewState>>({});
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [forwardsRevision, setForwardsRevision] = useState(0);
  const effectivePasteRef = useRef<string | null>(null);

  // Preview state (code file OR multi-repo Git diff)
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const lastPreviewSignatureRef = useRef<string | null>(null);

  // Appearance, Fonts, Command Palette & Desktop Window State
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearanceSettings());
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showCmdPalette, setShowCmdPalette] = useState(false);
  const [rightRequestedTab, setRightRequestedTab] = useState<{
    tab: "files" | "git" | "run";
    seq: number;
  } | null>(null);
  const [winMaximized, setWinMaximized] = useState(false);

  // Create Project modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [newProjMode, setNewProjMode] = useState<ProjectInitMode>("local");
  const [newName, setNewName] = useState("");
  const [newPath, setNewPath] = useState("");
  const [newSshHost, setNewSshHost] = useState("");
  const [newNodeEndpoint, setNewNodeEndpoint] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // New Session modal
  const [showSessionModal, setShowSessionModal] = useState(false);
  const [sessionModalProjectId, setSessionModalProjectId] = useState<string | null>(null);
  const [sessionMode, setSessionMode] = useState<SessionNodeMode>("local");
  const [sessionPresetId, setSessionPresetId] = useState<string>("shell");
  const [sessionPath, setSessionPath] = useState("");
  const [sessionSshHost, setSessionSshHost] = useState("");
  const [sessionEndpoint, setSessionEndpoint] = useState("");
  const [sessionTitle, setSessionTitle] = useState("");
  const [sessionCommands, setSessionCommands] = useState<CommandSpec[]>([]);
  const [sessionForwards, setSessionForwards] = useState<SessionLocation["forwards"]>([]);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionSubmitting, setSessionSubmitting] = useState(false);

  const updateProjectView = useCallback(
    (projectId: string, updater: (prev: ProjectViewState) => ProjectViewState) => {
      setProjectViews((prev) => {
        const current = prev[projectId] ?? EMPTY_PROJECT_VIEW;
        return { ...prev, [projectId]: updater(current) };
      });
    },
    [],
  );

  const refreshData = useCallback(async () => {
    try {
      const [h, ps, prs, ss, hosts, fonts] = await Promise.all([
        harborApi.health(),
        harborApi.listProjects(),
        harborApi.listPresets(),
        harborApi.listSessions(),
        harborApi.listSshHosts().catch(() => [] as SshHostEntry[]),
        harborApi.listFonts().catch(() => [] as string[]),
      ]);
      setHealth(h);
      setProjects(ps);
      setPresets(prs);
      setSessions(ss);
      setSshHosts(hosts);
      setSystemFonts(fonts);
      setActiveProjectId((curr) => {
        if (curr && ps.some((p) => p.id === curr)) return curr;
        return ps[0]?.id ?? null;
      });
    } catch {
      setHealth(null);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const ss = await harborApi.listSessions();
      setSessions(ss);
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void refreshData();
    const unsubStatus = harborWs.onStatus((connected) => {
      setWsConnected(connected);
      if (connected) void refreshData();
    });
    const unsubControl = harborWs.onControl((evt) => {
      if (evt.type === "projects_changed" || evt.type === "hello") {
        void refreshData();
      } else if (evt.type === "sessions_changed") {
        void refreshSessions();
      } else if (evt.type === "session_state_changed") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === evt.session_id
              ? { ...s, state: evt.state, exit_code: evt.exit_code }
              : s,
          ),
        );
      } else if (evt.type === "port_forwards_changed") {
        setForwardsRevision((r) => r + 1);
      } else if (evt.type === "session_notification") {
        if (!document.hasFocus() || evt.session_id !== effectivePasteRef.current) {
          sendDesktopNotification({
            title: evt.title,
            body: evt.body,
            projectId: evt.project_id,
            sessionId: evt.session_id,
          });
        }
      }
    });
    const unsubNotifyClick = onDesktopNotificationClick(({ projectId, sessionId }) => {
      if (projectId) {
        setActiveProjectId(projectId);
        if (sessionId) {
          updateProjectView(projectId, (prev) => ({
            ...prev,
            activeSessionId: sessionId,
            focusedSessionId: sessionId,
          }));
        }
      }
    });
    return () => {
      unsubStatus();
      unsubControl();
      unsubNotifyClick();
    };
  }, [refreshData, refreshSessions, updateProjectView]);

  useEffect(() => {
    const onWindowResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  useEffect(() => {
    saveAppearanceSettings(appearance);
    applyAppearanceToDocument(appearance);
  }, [appearance]);

  useEffect(() => {
    const wc = getDesktopWindowControls();
    if (!wc) return;
    void wc.isMaximized().then(setWinMaximized).catch(() => {});
    return wc.onMaximizedChange(setWinMaximized);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        setShowLeft((v) => !v);
      } else if (key === "e") {
        e.preventDefault();
        setShowPreview((v) => !v);
      } else if (key === "j") {
        e.preventDefault();
        setShowRight((v) => !v);
      } else if (key === "k") {
        e.preventDefault();
        setShowCmdPalette((v) => !v);
      } else if (key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        setAppearance((prev) =>
          normalizeAppearance({ ...prev, uiZoom: Math.min(150, prev.uiZoom + 10) }),
        );
      } else if (key === "-") {
        e.preventDefault();
        setAppearance((prev) =>
          normalizeAppearance({ ...prev, uiZoom: Math.max(80, prev.uiZoom - 10) }),
        );
      } else if (key === "0") {
        e.preventDefault();
        setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: 100 }));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeProjectSessions = activeProject
    ? sessions.filter((s) => s.project_id === activeProject.id)
    : [];
  const currentView = activeProject
    ? (projectViews[activeProject.id] ?? EMPTY_PROJECT_VIEW)
    : EMPTY_PROJECT_VIEW;

  const activeSessionId = currentView.activeSessionId;
  const secondarySessionId = currentView.secondarySessionId;
  const focusedSessionId = currentView.focusedSessionId;
  const splitMode = currentView.splitMode;

  const focusedSession =
    (focusedSessionId && activeProjectSessions.find((s) => s.id === focusedSessionId)) ||
    (activeSessionId && activeProjectSessions.find((s) => s.id === activeSessionId)) ||
    activeProjectSessions[0] ||
    null;

  const effectivePasteSessionId =
    focusedSession && focusedSession.state !== "stopped" && focusedSession.state !== "exited"
      ? focusedSession.id
      : null;
  effectivePasteRef.current = effectivePasteSessionId;

  // Clear preview if the focused session moved to a different <node, root_path>
  const currentTargetSig = sessionTargetSignature(focusedSession);
  useEffect(() => {
    if (lastPreviewSignatureRef.current !== currentTargetSig) {
      lastPreviewSignatureRef.current = currentTargetSig;
      setPreviewTarget(null);
      setPreviewError(null);
    }
  }, [currentTargetSig]);

  const handleSelectProject = (id: string) => {
    setActiveProjectId(id);
    setSpawnError(null);
  };

  const handleDeleteProject = async (id: string) => {
    try {
      await harborApi.deleteProject(id);
      await refreshData();
    } catch {
      // handled on next refresh
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newProjMode !== "empty" && !newPath.trim()) return;
    if (newProjMode === "empty" && !newName.trim()) return;
    setSubmitting(true);
    setAddError(null);
    try {
      const payload =
        newProjMode === "empty"
          ? { name: newName.trim(), root_path: null, node: null }
          : {
              name: newName.trim() ? newName.trim() : null,
              root_path: newPath.trim(),
              node: buildNodeRef(newProjMode, newSshHost, newNodeEndpoint),
            };
      const created = await harborApi.registerProject(payload);
      setShowAddModal(false);
      setNewPath("");
      setNewName("");
      setNewSshHost("");
      setNewNodeEndpoint("");
      setNewProjMode("local");
      await refreshData();
      setActiveProjectId(created.id);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const applyLocationToSessionModal = (loc: SessionLocation) => {
    setSessionPath(loc.root_path);
    setSessionCommands(loc.commands);
    setSessionForwards(loc.forwards);
    if (loc.node.kind === "ssh") {
      setSessionMode("ssh");
      setSessionSshHost(loc.node.ssh_host);
      setSessionEndpoint("");
      setSessionPresetId("shell");
    } else if (loc.node.kind === "remote_daemon") {
      setSessionMode("remote_daemon");
      setSessionEndpoint(loc.node.endpoint);
      setSessionSshHost("");
    } else {
      setSessionMode("local");
      setSessionSshHost("");
      setSessionEndpoint("");
    }
  };

  const openNewSessionModal = (projectId: string, presetNode?: NodeRef, presetPath?: string) => {
    const proj = projects.find((p) => p.id === projectId) ?? activeProject;
    if (!proj) return;
    if (proj.id !== activeProjectId) {
      setActiveProjectId(proj.id);
    }
    setSessionModalProjectId(proj.id);
    setSessionError(null);
    setSessionTitle("");

    const defaultPreset = presets.some((p) => p.id === "claude-code")
      ? "claude-code"
      : (presets[0]?.id ?? "shell");

    if (presetNode && presetPath) {
      const matchedLoc = proj.locations.find(
        (l) => l.root_path === presetPath && l.node.kind === presetNode.kind,
      );
      setSessionCommands(matchedLoc?.commands ?? []);
      setSessionForwards(matchedLoc?.forwards ?? []);
      setSessionPath(presetPath);
      if (presetNode.kind === "ssh") {
        setSessionMode("ssh");
        setSessionSshHost(presetNode.ssh_host);
        setSessionEndpoint("");
        setSessionPresetId("shell");
      } else if (presetNode.kind === "remote_daemon") {
        setSessionMode("remote_daemon");
        setSessionEndpoint(presetNode.endpoint);
        setSessionSshHost("");
        setSessionPresetId(defaultPreset);
      } else {
        setSessionMode("local");
        setSessionSshHost("");
        setSessionEndpoint("");
        setSessionPresetId(defaultPreset);
      }
    } else if (focusedSession && focusedSession.project_id === proj.id) {
      setSessionPath(focusedSession.root_path);
      setSessionCommands(focusedSession.commands);
      setSessionForwards(focusedSession.forwards);
      if (focusedSession.node.kind === "ssh") {
        setSessionMode("ssh");
        setSessionSshHost(focusedSession.node.ssh_host);
        setSessionEndpoint("");
        setSessionPresetId("shell");
      } else if (focusedSession.node.kind === "remote_daemon") {
        setSessionMode("remote_daemon");
        setSessionEndpoint(focusedSession.node.endpoint);
        setSessionSshHost("");
        setSessionPresetId(defaultPreset);
      } else {
        setSessionMode("local");
        setSessionSshHost("");
        setSessionEndpoint("");
        setSessionPresetId(defaultPreset);
      }
    } else if (proj.locations[0]) {
      setSessionPresetId(proj.locations[0].node.kind === "ssh" ? "shell" : defaultPreset);
      applyLocationToSessionModal(proj.locations[0]);
    } else {
      setSessionMode("local");
      setSessionPath("");
      setSessionSshHost("");
      setSessionEndpoint("");
      setSessionCommands([]);
      setSessionForwards([]);
      setSessionPresetId(defaultPreset);
    }
    setShowSessionModal(true);
  };

  const spawnAndActivateSession = async (payload: Parameters<typeof harborApi.createSession>[0]) => {
    setSpawnError(null);
    const created = await harborApi.createSession(payload);
    setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
    updateProjectView(created.project_id, (prev) => ({
      ...prev,
      activeSessionId: created.id,
      focusedSessionId: created.id,
    }));
    await refreshData();
    return created;
  };

  const handleLaunchNewSessionModal = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetProjectId = sessionModalProjectId ?? activeProjectId;
    if (!targetProjectId || !sessionPath.trim()) return;
    setSessionSubmitting(true);
    setSessionError(null);
    try {
      const node = buildNodeRef(sessionMode, sessionSshHost, sessionEndpoint);
      await spawnAndActivateSession({
        project_id: targetProjectId,
        node,
        root_path: sessionPath.trim(),
        preset_id: sessionMode === "ssh" ? "shell" : sessionPresetId,
        command: null,
        args: null,
        cwd_rel: null,
        title: sessionTitle.trim() ? sessionTitle.trim() : null,
        commands: sessionCommands,
        forwards: sessionForwards,
        cols: 120,
        rows: 36,
      });
      setShowSessionModal(false);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSessionSubmitting(false);
    }
  };

  const handleLaunchPresetAtLocation = async (
    preset: AgentPreset,
    loc: SessionLocation,
    cwdRel?: string,
  ) => {
    if (!activeProject) return;
    try {
      await spawnAndActivateSession({
        project_id: activeProject.id,
        node: loc.node,
        root_path: loc.root_path,
        preset_id: loc.node.kind === "ssh" ? "shell" : preset.id,
        command: null,
        args: null,
        cwd_rel: cwdRel && cwdRel !== "." ? cwdRel : null,
        title: null,
        commands: loc.commands,
        forwards: loc.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchShellInSession = async (base: SessionSummary, cwdRel?: string) => {
    try {
      await spawnAndActivateSession({
        project_id: base.project_id,
        node: base.node,
        root_path: base.root_path,
        preset_id: "shell",
        command: null,
        args: null,
        cwd_rel: cwdRel && cwdRel !== "." ? cwdRel : null,
        title:
          base.node.kind === "ssh"
            ? `SSH · ${base.node.ssh_host}`
            : base.node.kind === "remote_daemon"
              ? `Node Shell`
              : null,
        commands: base.commands,
        forwards: base.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunCommand = async (base: SessionSummary, cmd: CommandSpec) => {
    try {
      const shellCmd =
        base.node.kind === "ssh"
          ? { command: cmd.cmd, args: [] as string[] }
          : processShellWrapper(cmd.cmd);
      await spawnAndActivateSession({
        project_id: base.project_id,
        node: base.node,
        root_path: base.root_path,
        preset_id: null,
        command: shellCmd.command,
        args: shellCmd.args,
        cwd_rel: null,
        title: cmd.name,
        commands: base.commands,
        forwards: base.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopSession = async (id: string) => {
    try {
      const stopped = await harborApi.stopSession(id);
      setSessions((prev) => prev.map((s) => (s.id === id ? stopped : s)));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestartSession = async (session: SessionSummary, resume = false) => {
    try {
      const restarted = await harborApi.restartSession(session.id, resume);
      setSessions((prev) => prev.map((s) => (s.id === restarted.id ? restarted : s)));
      harborWs.resubscribeSession(restarted.id);
      updateProjectView(restarted.project_id, (prev) => ({
        ...prev,
        activeSessionId: restarted.id,
        focusedSessionId: restarted.id,
      }));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSession = async (id: string) => {
    try {
      await harborApi.deleteSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      setProjectViews((prev) => {
        const next: Record<string, ProjectViewState> = {};
        for (const [pid, view] of Object.entries(prev)) {
          next[pid] = {
            ...view,
            activeSessionId: view.activeSessionId === id ? null : view.activeSessionId,
            secondarySessionId: view.secondarySessionId === id ? null : view.secondarySessionId,
            focusedSessionId: view.focusedSessionId === id ? null : view.focusedSessionId,
          };
        }
        return next;
      });
    } catch {
      // ignore
    }
  };

  const handleToggleSplit = () => {
    if (!activeProject) return;
    updateProjectView(activeProject.id, (prev) => {
      const nextSplit = !prev.splitMode;
      let nextSecondary = prev.secondarySessionId;
      if (nextSplit && !nextSecondary) {
        const primary =
          activeProjectSessions.find((s) => s.id === prev.activeSessionId)?.id ??
          activeProjectSessions[0]?.id ??
          null;
        nextSecondary = activeProjectSessions.find((s) => s.id !== primary)?.id ?? null;
      }
      return {
        ...prev,
        splitMode: nextSplit,
        secondarySessionId: nextSecondary,
      };
    });
  };

  const handleSelectFile = async (relPath: string) => {
    if (!focusedSession) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await harborApi.readSessionFile(focusedSession.id, relPath);
      setPreviewTarget({ kind: "file", data: res });
    } catch (err) {
      setPreviewTarget(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSelectDiff = async (repoRelPath: string, filePath?: string, staged = false) => {
    if (!focusedSession) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await harborApi.getSessionGitDiff(focusedSession.id, repoRelPath, filePath, staged);
      setPreviewTarget({ kind: "diff", data: res });
    } catch (err) {
      setPreviewTarget(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSendToTui = async (text: string) => {
    if (!effectivePasteSessionId) return;
    try {
      await harborApi.pasteSession(effectivePasteSessionId, { text, submit: false });
    } catch {
      // ignore
    }
  };

  const startResize = (
    wrapRef: React.RefObject<HTMLDivElement | null>,
    setter: React.Dispatch<React.SetStateAction<number>>,
    initial: number,
    sign: 1 | -1,
    min: number,
    max: number,
  ) => {
    return (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const resizerEl = e.currentTarget;
      const startX = e.clientX;
      const startWidth = wrapRef.current?.offsetWidth ?? initial;
      let latestWidth = startWidth;

      const otherSideWidths =
        (wrapRef !== leftWrapRef && showLeft
          ? (leftWrapRef.current?.offsetWidth ?? leftWidth)
          : 0) +
        (wrapRef !== previewWrapRef && showPreview
          ? (previewWrapRef.current?.offsetWidth ?? previewWidth)
          : 0) +
        (wrapRef !== rightWrapRef && showRight
          ? (rightWrapRef.current?.offsetWidth ?? rightWidth)
          : 0);
      const resizerCount = (showLeft ? 1 : 0) + (showPreview ? 1 : 0) + (showRight ? 1 : 0);
      const viewportLimit = Math.max(
        min,
        window.innerWidth - 260 - 46 - 12 - otherSideWidths - resizerCount * 6,
      );
      const effectiveMax = Math.min(max, viewportLimit);

      resizerEl.classList.add("dragging");
      const prevSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: MouseEvent) => {
        const delta = (ev.clientX - startX) * sign;
        latestWidth = Math.max(min, Math.min(effectiveMax, startWidth + delta));
        if (wrapRef.current) {
          wrapRef.current.style.width = `${latestWidth}px`;
        }
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        resizerEl.classList.remove("dragging");
        document.body.style.userSelect = prevSelect;
        document.body.style.cursor = prevCursor;
        setter(latestWidth);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  };

  const rawLeft = showLeft ? leftWidth : 0;
  const rawPreview = showPreview ? previewWidth : 0;
  const rawRight = showRight ? rightWidth : 0;
  const resizerAllowance =
    ((showLeft ? 1 : 0) + (showPreview ? 1 : 0) + (showRight ? 1 : 0)) * 6;
  const railAndGutterAllowance = 46 + 12; // 40px activity rail + 6px gap + 12px outer padding
  const maxSideBudget = Math.max(
    240,
    viewportWidth - 260 - railAndGutterAllowance - resizerAllowance,
  );
  const totalSide = rawLeft + rawPreview + rawRight;
  const scale = totalSide > maxSideBudget ? maxSideBudget / totalSide : 1;

  const displayLeftWidth = Math.round(rawLeft * scale);
  const displayPreviewWidth = Math.round(rawPreview * scale);
  const displayRightWidth = Math.round(rawRight * scale);

  const windowControls = getDesktopWindowControls();
  const isElectron = getDesktopRuntime() === "electron";
  const isMacDesktop = isElectron && getDesktopPlatform() === "darwin";

  const modalProject =
    projects.find((p) => p.id === (sessionModalProjectId ?? activeProjectId)) ?? activeProject;

  return (
    <div className="harbor-shell">
      <header
        className={`topbar ${isMacDesktop ? "mac-inset" : ""}`}
        onDoubleClick={() => windowControls?.toggleMaximize()}
      >
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">H</span>
            <span>Harbor</span>
          </div>
          <span className="divider-v" />
          <div className="breadcrumb">
            {activeProject ? (
              <>
                <span className="breadcrumb-name">{activeProject.name}</span>
                {focusedSession ? (
                  <span className="tag">
                    {focusedSession.node.kind === "remote_daemon"
                      ? `node · ${focusedSession.title}`
                      : focusedSession.node.kind === "ssh"
                        ? `ssh · ${focusedSession.node.ssh_host}`
                        : focusedSession.repos.length > 1
                          ? `multi-repo (${focusedSession.repos.length})`
                          : focusedSession.repos.length === 1
                            ? `git · ${focusedSession.repos[0]?.branch ?? "repo"}`
                            : focusedSession.title}
                  </span>
                ) : (
                  <span className="tag">{activeProjectSessions.length} sessions</span>
                )}
              </>
            ) : (
              <span>No project selected</span>
            )}
          </div>
        </div>

        <button
          type="button"
          className="cmd-trigger"
          onClick={() => setShowCmdPalette(true)}
          title="Command Palette (Cmd/Ctrl+K)"
        >
          <Search size={12} />
          <span className="tree-name">Jump to project, session, command…</span>
          <span className="kbd">Ctrl K</span>
        </button>

        <div className="topbar-right">
          <button
            className={`icon-btn ${showLeft ? "active" : ""}`}
            onClick={() => setShowLeft((v) => !v)}
            aria-label="Toggle Left Sidebar"
            title="Toggle Left Sidebar (Cmd/Ctrl+B)"
          >
            <PanelLeft size={14} />
          </button>
          <button
            className={`icon-btn ${showPreview ? "active" : ""}`}
            onClick={() => setShowPreview((v) => !v)}
            title="Toggle Preview Stage (Cmd/Ctrl+E)"
          >
            <Columns2 size={14} />
            Preview
          </button>
          <button
            className={`icon-btn ${showRight ? "active" : ""}`}
            onClick={() => setShowRight((v) => !v)}
            aria-label="Toggle Right Sidebar"
            title="Toggle Right Sidebar (Cmd/Ctrl+J)"
          >
            <PanelRight size={14} />
          </button>

          {windowControls && !isMacDesktop && (
            <>
              <span className="divider-v" />
              <div className="win-controls">
                <button
                  type="button"
                  className="win-btn"
                  onClick={() => windowControls.minimize()}
                  aria-label="Minimize window"
                  title="Minimize"
                >
                  <Minus size={12} />
                </button>
                <button
                  type="button"
                  className="win-btn"
                  onClick={() => windowControls.toggleMaximize()}
                  aria-label={winMaximized ? "Restore window" : "Maximize window"}
                  title={winMaximized ? "Restore" : "Maximize"}
                >
                  <Square size={10} />
                </button>
                <button
                  type="button"
                  className="win-btn close"
                  onClick={() => windowControls.close()}
                  aria-label="Close window"
                  title="Close"
                >
                  <X size={13} />
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      <div className="panes">
        <nav className="activity-rail" aria-label="Workspace Rail">
          <button
            type="button"
            className={`rail-btn ${showLeft ? "active" : ""}`}
            onClick={() => setShowLeft((v) => !v)}
            aria-label="Toggle Projects and Sessions sidebar"
            title="Projects & Sessions (Cmd/Ctrl+B)"
          >
            <FolderTree size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showCmdPalette ? "active" : ""}`}
            onClick={() => setShowCmdPalette(true)}
            aria-label="Open Command Palette"
            title="Command Palette (Cmd/Ctrl+K)"
          >
            <Search size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showRight && rightRequestedTab?.tab === "git" ? "active" : ""}`}
            onClick={() => {
              setShowRight(true);
              setRightRequestedTab({ tab: "git", seq: Date.now() });
            }}
            aria-label="Inspect Git Changes"
            title="Inspect Git Changes"
          >
            <GitBranch size={16} />
          </button>
          <button
            type="button"
            className="rail-btn"
            onClick={() => {
              if (activeProject) {
                openNewSessionModal(activeProject.id);
              } else {
                setAddError(null);
                setShowAddModal(true);
              }
            }}
            aria-label={activeProject ? `Quick New Session in ${activeProject.name}` : "Quick Create Project"}
            title={activeProject ? `Quick New Session in ${activeProject.name}` : "Quick Create Project"}
          >
            <Plus size={16} />
          </button>
          <div className="rail-spacer" />
          <button
            type="button"
            className={`rail-btn ${showSettings ? "active" : ""}`}
            onClick={() => setShowSettings(true)}
            aria-label="Appearance, Nerd Fonts and Zoom Settings"
            title="Appearance, Nerd Fonts & Zoom (Cmd/Ctrl+,)"
          >
            <Settings size={16} />
          </button>
        </nav>
        {showLeft && (
          <>
            <div
              ref={leftWrapRef}
              style={{
                width: displayLeftWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <LeftSidebar
                projects={projects}
                sessions={sessions}
                activeProjectId={activeProjectId}
                activeSessionId={focusedSession?.id ?? null}
                onSelectProject={handleSelectProject}
                onDeleteProject={(id) => void handleDeleteProject(id)}
                onSelectSession={(projectId, sessionId) => {
                  if (projectId !== activeProjectId) {
                    setActiveProjectId(projectId);
                  }
                  updateProjectView(projectId, (prev) => ({
                    ...prev,
                    activeSessionId: sessionId,
                    focusedSessionId: sessionId,
                  }));
                }}
                onRestartSession={(s) => void handleRestartSession(s, false)}
                onDeleteSession={(id) => void handleDeleteSession(id)}
                onOpenAddProjectModal={() => {
                  setAddError(null);
                  setShowAddModal(true);
                }}
                onOpenNewSessionModal={openNewSessionModal}
              />
            </div>
            <div
              className="resizer"
              onMouseDown={startResize(leftWrapRef, setLeftWidth, leftWidth, 1, 190, 420)}
            />
          </>
        )}

        <AgentStage
          project={activeProject}
          sessions={sessions}
          activeSessionId={activeSessionId}
          secondarySessionId={secondarySessionId}
          focusedSessionId={focusedSessionId}
          splitMode={splitMode}
          appearance={appearance}
          presets={presets}
          spawnError={spawnError}
          onSelectSession={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                activeSessionId: id,
              }));
            }
          }}
          onSelectSecondary={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                secondarySessionId: id,
              }));
            }
          }}
          onFocusSession={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                focusedSessionId: id,
              }));
            }
          }}
          onToggleSplit={handleToggleSplit}
          onStopSession={(id) => void handleStopSession(id)}
          onRestartSession={(s, resume) => void handleRestartSession(s, Boolean(resume))}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onLaunchPresetAtLocation={(preset, loc, cwdRel) =>
            void handleLaunchPresetAtLocation(preset, loc, cwdRel)
          }
          onLaunchShellInSession={(s, cwdRel) => void handleLaunchShellInSession(s, cwdRel)}
          onOpenNewSessionModal={(pid) => openNewSessionModal(pid)}
          onOpenAddProjectModal={() => {
            setAddError(null);
            setShowAddModal(true);
          }}
        />

        {showPreview && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(
                previewWrapRef,
                setPreviewWidth,
                previewWidth,
                -1,
                280,
                920,
              )}
            />
            <div
              ref={previewWrapRef}
              style={{
                width: displayPreviewWidth,
                maxWidth: "45vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <PreviewStage
                target={previewTarget}
                loading={previewLoading}
                error={previewError}
                hasActiveSession={effectivePasteSessionId !== null}
                onToggleDiffStaged={(staged) => {
                  if (previewTarget?.kind === "diff") {
                    void handleSelectDiff(
                      previewTarget.data.repo_rel_path,
                      previewTarget.data.file_path ?? undefined,
                      staged,
                    );
                  }
                }}
                onSendToTui={(text) => void handleSendToTui(text)}
                onClose={() => setShowPreview(false)}
              />
            </div>
          </>
        )}

        {showRight && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(rightWrapRef, setRightWidth, rightWidth, -1, 220, 480)}
            />
            <div
              ref={rightWrapRef}
              style={{
                width: displayRightWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <RightSidebar
                session={focusedSession}
                activeFilePath={
                  previewTarget?.kind === "file" ? previewTarget.data.rel_path : null
                }
                forwardsRevision={forwardsRevision}
                requestedTab={rightRequestedTab}
                onOpenNewSession={() => {
                  if (activeProject) {
                    openNewSessionModal(activeProject.id);
                  } else {
                    setAddError(null);
                    setShowAddModal(true);
                  }
                }}
                onSelectFile={handleSelectFile}
                onSelectDiff={(repo, file, staged) =>
                  void handleSelectDiff(repo, file, staged)
                }
                onQuickPasteRef={(relPath) => void handleSendToTui(`@${relPath} `)}
                onRunCommand={(s, cmd) => void handleRunCommand(s, cmd)}
              />
            </div>
          </>
        )}
      </div>

      <footer className="statusbar">
        <div className="statusbar-group">
          <div
            className="daemon-pill"
            title={`Daemon endpoint: ${harborApi.baseUrl || window.location.origin}`}
          >
            <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
            {health
              ? `daemon v${health.version} · ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`
              : "daemon offline"}
          </div>
          {focusedSession && (
            <span className="status-item" title={focusedSession.root_path}>
              {focusedSession.node.kind === "remote_daemon"
                ? `node · ${focusedSession.node.endpoint.replace(/^https?:\/\//, "")}`
                : focusedSession.node.kind === "ssh"
                  ? `ssh · ${focusedSession.node.ssh_host}`
                  : focusedSession.repos[0]?.branch
                    ? `git:${focusedSession.repos[0].branch}`
                    : "local"}
            </span>
          )}
        </div>

        <div className="statusbar-group">
          <button
            type="button"
            className="status-btn"
            onClick={() => setShowSettings(true)}
            title="Configure terminal Nerd Font & size"
          >
            {shortFontLabel(appearance.terminalFontFamily)} · {appearance.terminalFontSize}px
          </button>
          <button
            type="button"
            className="status-btn"
            onClick={() => setShowSettings(true)}
            title="UI Zoom (Ctrl/Cmd +/-/0)"
          >
            {appearance.uiZoom}%
          </button>
        </div>
      </footer>

      <CommandPalette
        open={showCmdPalette}
        projects={projects}
        sessions={sessions}
        onClose={() => setShowCmdPalette(false)}
        onSelectProject={(projectId) => handleSelectProject(projectId)}
        onSelectSession={(projectId, sessionId) => {
          if (projectId !== activeProjectId) {
            setActiveProjectId(projectId);
          }
          updateProjectView(projectId, (prev) => ({
            ...prev,
            activeSessionId: sessionId,
            focusedSessionId: sessionId,
          }));
        }}
        onOpenAddProject={() => {
          setAddError(null);
          setShowAddModal(true);
        }}
        onOpenNewSession={() => {
          if (activeProject) {
            openNewSessionModal(activeProject.id);
          } else {
            setAddError(null);
            setShowAddModal(true);
          }
        }}
        onOpenSettings={() => setShowSettings(true)}
        onToggleLeft={() => setShowLeft((v) => !v)}
        onTogglePreview={() => setShowPreview((v) => !v)}
        onToggleRight={() => setShowRight((v) => !v)}
        onToggleSplit={handleToggleSplit}
        onZoomDelta={(delta) =>
          setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: prev.uiZoom + delta }))
        }
        onZoomReset={() => setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: 100 }))}
      />

      <SettingsModal
        open={showSettings}
        appearance={appearance}
        systemFonts={systemFonts}
        onChange={(next) => setAppearance(normalizeAppearance(next))}
        onClose={() => setShowSettings(false)}
      />

      <datalist id="harbor-ssh-hosts">
        {sshHosts.map((h) => (
          <option key={h.host} value={h.host}>
            {h.host_name ? `${h.user ? `${h.user}@` : ""}${h.host_name}` : h.host}
          </option>
        ))}
      </datalist>

      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateProject}
          >
            <h2>Create Project</h2>
            <div className="seg-tabs" style={{ margin: "2px 0" }}>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "local" ? "active" : ""}`}
                onClick={() => setNewProjMode("local")}
              >
                Local Folder
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "ssh" ? "active" : ""}`}
                onClick={() => setNewProjMode("ssh")}
              >
                Remote SSH
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "remote_daemon" ? "active" : ""}`}
                onClick={() => setNewProjMode("remote_daemon")}
              >
                Harbor Node
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "empty" ? "active" : ""}`}
                onClick={() => setNewProjMode("empty")}
              >
                Empty
              </button>
            </div>

            {newProjMode === "ssh" && (
              <div className="field">
                <label htmlFor="project-ssh-host">SSH Host Alias (from ~/.ssh/config)</label>
                <input
                  id="project-ssh-host"
                  list="harbor-ssh-hosts"
                  value={newSshHost}
                  onChange={(e) => setNewSshHost(e.target.value)}
                  placeholder="gpu-dev"
                  required
                />
              </div>
            )}

            {newProjMode === "remote_daemon" && (
              <div className="field">
                <label htmlFor="project-node-endpoint">Harbor Node Endpoint</label>
                <input
                  id="project-node-endpoint"
                  value={newNodeEndpoint}
                  onChange={(e) => setNewNodeEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:4748"
                  required
                />
              </div>
            )}

            {newProjMode !== "empty" && (
              <div className="field">
                <label htmlFor="project-path">
                  {newProjMode === "local" ? "Initial Directory Path" : "Remote Directory Path"}
                </label>
                <input
                  id="project-path"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder={
                    newProjMode === "local"
                      ? "/home/user/ws/my-project"
                      : "/workspace/remote-proj"
                  }
                  autoFocus
                  required
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="project-name">
                Project Name{newProjMode === "empty" ? "" : " (optional)"}
              </label>
              <input
                id="project-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={newProjMode === "empty" ? "My Cross-Machine Project" : "Auto-derived from folder"}
                autoFocus={newProjMode === "empty"}
                required={newProjMode === "empty"}
              />
            </div>

            {addError && <div className="error-banner">{addError}</div>}

            <div className="modal-actions">
              <button type="button" className="btn-ghost" onClick={() => setShowAddModal(false)}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={
                  submitting ||
                  (newProjMode === "empty" ? !newName.trim() : !newPath.trim())
                }
              >
                {submitting ? "Creating…" : "Create Project"}
              </button>
            </div>
          </form>
        </div>
      )}

      {showSessionModal && modalProject && (
        <div className="modal-backdrop" onClick={() => setShowSessionModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleLaunchNewSessionModal}
          >
            <h2>New Session in {modalProject.name}</h2>

            {modalProject.locations.length > 0 && (
              <div className="field">
                <label>Remembered Locations</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {modalProject.locations.map((loc) => (
                    <button
                      key={loc.id}
                      type="button"
                      className="location-chip"
                      onClick={() => applyLocationToSessionModal(loc)}
                      title={loc.root_path}
                    >
                      <span>{loc.label}</span>
                      {(loc.node.kind === "ssh" || loc.node.kind === "remote_daemon") && (
                        <span className="tag">
                          {loc.node.kind === "ssh" ? `ssh:${loc.node.ssh_host}` : "node"}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="seg-tabs" style={{ margin: "2px 0" }}>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "local" ? "active" : ""}`}
                onClick={() => setSessionMode("local")}
              >
                Local
              </button>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "ssh" ? "active" : ""}`}
                onClick={() => {
                  setSessionMode("ssh");
                  setSessionPresetId("shell");
                }}
              >
                SSH Host
              </button>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "remote_daemon" ? "active" : ""}`}
                onClick={() => setSessionMode("remote_daemon")}
              >
                Harbor Node
              </button>
            </div>

            {sessionMode !== "ssh" && (
              <div className="field">
                <label>Agent / Shell</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`location-chip ${sessionPresetId === p.id ? "active" : ""}`}
                      onClick={() => setSessionPresetId(p.id)}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sessionMode === "ssh" && (
              <div className="field">
                <label htmlFor="session-ssh-host">SSH Host Alias</label>
                <input
                  id="session-ssh-host"
                  list="harbor-ssh-hosts"
                  value={sessionSshHost}
                  onChange={(e) => setSessionSshHost(e.target.value)}
                  placeholder="gpu-dev"
                  required
                />
              </div>
            )}

            {sessionMode === "remote_daemon" && (
              <div className="field">
                <label htmlFor="session-node-endpoint">Harbor Node Endpoint</label>
                <input
                  id="session-node-endpoint"
                  value={sessionEndpoint}
                  onChange={(e) => setSessionEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:4748"
                  required
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="session-path">Directory Path</label>
              <input
                id="session-path"
                value={sessionPath}
                onChange={(e) => setSessionPath(e.target.value)}
                placeholder={
                  sessionMode === "local" ? "/home/user/ws/proj" : "/workspace/remote-proj"
                }
                autoFocus
                required
              />
            </div>

            <div className="field">
              <label htmlFor="session-title">Session Title (optional)</label>
              <input
                id="session-title"
                value={sessionTitle}
                onChange={(e) => setSessionTitle(e.target.value)}
                placeholder="Auto-derived from preset"
              />
            </div>

            {sessionError && <div className="error-banner">{sessionError}</div>}

            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowSessionModal(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={sessionSubmitting || !sessionPath.trim()}
              >
                {sessionSubmitting ? "Launching…" : "Launch Session"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function processShellWrapper(rawCmd: string): { command: string; args: string[] } {
  return { command: "/bin/sh", args: ["-c", rawCmd] };
}
