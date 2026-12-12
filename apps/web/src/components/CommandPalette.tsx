import {
  AlertTriangle,
  Columns2,
  FileSearch,
  Folder,
  FolderPlus,
  Maximize2,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Terminal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Project, SessionSummary } from "../generated";
import { formatShortcut } from "../utils/shortcuts";
import { sessionExitCode, useDisplayState } from "../utils/sessionStatus";
import { SessionStateGlyph, sessionStateLabel } from "./SessionStateBadge";

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  badge?: string;
  icon: ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  projects: Project[];
  sessions: SessionSummary[];
  waitingApprovalCount: number;
  onClose: () => void;
  onSelectProject: (projectId: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onJumpNextApproval: () => void;
  onTriggerTerminalSearch: () => void;
  onOpenQuickOpen?: () => void;
  onOpenWorkspaceSearch?: () => void;
  onToggleMaximizeStage: () => void;
  onToggleSurface?: () => void;
  activeSurface?: "project" | "global";
  onOpenAddProject: () => void;
  onOpenNewSession: () => void;
  onOpenSettings: () => void;
  onToggleLeft: () => void;
  onTogglePreview: () => void;
  onToggleRight: () => void;
  onToggleSplit: () => void;
  onZoomDelta: (delta: number) => void;
  onZoomReset: () => void;
}

export function CommandPalette({
  open,
  projects,
  sessions,
  waitingApprovalCount,
  onClose,
  onSelectProject,
  onSelectSession,
  onJumpNextApproval,
  onTriggerTerminalSearch,
  onOpenQuickOpen,
  onOpenWorkspaceSearch,
  onToggleMaximizeStage,
  onToggleSurface,
  activeSurface = "project",
  onOpenAddProject,
  onOpenNewSession,
  onOpenSettings,
  onToggleLeft,
  onTogglePreview,
  onToggleRight,
  onToggleSplit,
  onZoomDelta,
  onZoomReset,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    inputRef.current?.focus();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onWinKey, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onWinKey, true);
    };
  }, [open]);

  const statusFor = useDisplayState();
  const items = useMemo<CommandItem[]>(() => {
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const out: CommandItem[] = [];

    for (const s of sessions) {
      const projName = projectMap.get(s.project_id)?.name ?? "Project";
      const exitCode = sessionExitCode(s);
      out.push({
        id: `session:${s.id}`,
        label: s.title,
        hint: `${projName} · ${s.root_path} · ${sessionStateLabel(statusFor(s), exitCode)}`,
        badge: s.node.kind === "remote_daemon" ? "NODE" : s.node.kind === "ssh" ? "SSH" : undefined,
        icon: <SessionStateGlyph state={statusFor(s)} exitCode={exitCode} />,
        run: () => onSelectSession(s.project_id, s.id),
      });
    }

    for (const p of projects) {
      out.push({
        id: `project:${p.id}`,
        label: `Switch to ${p.name}`,
        hint: p.locations[0]?.root_path ?? "No locations yet",
        icon: <Folder size={14} color="var(--accent)" />,
        run: () => onSelectProject(p.id),
      });
    }

    if (waitingApprovalCount > 0) {
      out.unshift({
        id: "act:next-approval",
        label: "Jump to Next Session Needing Attention",
        hint: `${waitingApprovalCount} needing attention`,
        badge: formatShortcut("nextApproval") || undefined,
        icon: <AlertTriangle size={14} color="var(--status-warn)" />,
        run: onJumpNextApproval,
      });
    }

    out.push(
      {
        id: "act:new-session",
        label: "New Session",
        hint: "Launch local, SSH, or Harbor Node session",
        icon: <Plus size={14} />,
        run: onOpenNewSession,
      },
      {
        id: "act:new-project",
        label: "Create Project",
        hint: "Add local, SSH, or Harbor Node project",
        icon: <FolderPlus size={14} />,
        run: onOpenAddProject,
      },
      {
        id: "act:quick-open",
        label: "Quick Open File",
        hint: "Fuzzy find any file in active session workspace",
        badge: formatShortcut("quickOpen") || undefined,
        icon: <FileSearch size={14} />,
        run: () => onOpenQuickOpen?.(),
      },
      {
        id: "act:workspace-search",
        label: "Search in Workspace",
        hint: "Full-text search across repositories",
        badge: formatShortcut("workspaceSearch") || undefined,
        icon: <Search size={14} />,
        run: () => onOpenWorkspaceSearch?.(),
      },
      {
        id: "act:term-search",
        label: "Find in Terminal",
        hint: "Search active terminal buffer",
        badge: formatShortcut("terminalSearch") || undefined,
        icon: <Search size={14} />,
        run: onTriggerTerminalSearch,
      },
      {
        id: "act:max-stage",
        label: "Toggle Maximize Current Tab",
        hint: "Hide or restore sidebars and preview",
        badge: formatShortcut("maximizeStage") || undefined,
        icon: <Maximize2 size={14} />,
        run: onToggleMaximizeStage,
      },
      ...(onToggleSurface
        ? [
            {
              id: "act:toggle-surface",
              label:
                activeSurface === "global"
                  ? "Switch to Project Workspace"
                  : "Switch to Global Workspace",
              hint: "Toggle cross-project global surface and active project workbench",
              icon: <Terminal size={14} />,
              run: onToggleSurface,
            },
          ]
        : []),
      {
        id: "act:settings",
        label: "Appearance, Font & Shortcuts Settings",
        hint: "Customize Nerd Font, renderer, and review keybindings",
        badge: formatShortcut("settings") || undefined,
        icon: <Settings size={14} />,
        run: onOpenSettings,
      },
      {
        id: "act:split",
        label: "Toggle Split TUI View",
        hint: "View two sessions side by side",
        icon: <Columns2 size={14} />,
        run: onToggleSplit,
      },
      {
        id: "act:left",
        label: "Toggle Projects Sidebar",
        badge: formatShortcut("toggleLeftSidebar") || undefined,
        icon: <PanelLeft size={14} />,
        run: onToggleLeft,
      },
      {
        id: "act:preview",
        label: "Toggle Preview Stage",
        badge: formatShortcut("togglePreviewStage") || undefined,
        icon: <Terminal size={14} />,
        run: onTogglePreview,
      },
      {
        id: "act:right",
        label: "Toggle Explorer Sidebar",
        badge: formatShortcut("toggleRightSidebar") || undefined,
        icon: <PanelRight size={14} />,
        run: onToggleRight,
      },
      {
        id: "act:zoom-in",
        label: "Zoom In",
        badge: formatShortcut("zoomIn") || undefined,
        icon: <ZoomIn size={14} />,
        run: () => onZoomDelta(10),
      },
      {
        id: "act:zoom-out",
        label: "Zoom Out",
        badge: formatShortcut("zoomOut") || undefined,
        icon: <ZoomOut size={14} />,
        run: () => onZoomDelta(-10),
      },
      {
        id: "act:zoom-reset",
        label: "Reset Zoom to 100%",
        badge: formatShortcut("zoomReset") || undefined,
        icon: <ZoomIn size={14} />,
        run: onZoomReset,
      },
    );

    const needle = query.trim().toLowerCase();
    if (!needle) return out;
    return out.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) ||
        (item.hint && item.hint.toLowerCase().includes(needle)),
    );
  }, [
    statusFor,
    projects,
    sessions,
    waitingApprovalCount,
    query,
    onSelectProject,
    onSelectSession,
    onJumpNextApproval,
    onTriggerTerminalSearch,
    onOpenQuickOpen,
    onOpenWorkspaceSearch,
    onToggleMaximizeStage,
    onToggleSurface,
    activeSurface,
    onOpenNewSession,
    onOpenAddProject,
    onOpenSettings,
    onToggleSplit,
    onToggleLeft,
    onTogglePreview,
    onToggleRight,
    onZoomDelta,
    onZoomReset,
  ]);

  useEffect(() => {
    setCursor((prev) => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)));
  }, [items.length]);

  if (!open) return null;

  const execute = (item: CommandItem) => {
    onClose();
    item.run();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="cmd-palette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setCursor((c) => (items.length === 0 ? 0 : (c + 1) % items.length));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setCursor((c) => (items.length === 0 ? 0 : (c - 1 + items.length) % items.length));
          } else if (e.key === "Enter" && items[cursor]) {
            e.preventDefault();
            execute(items[cursor]);
          }
        }}
      >
        <div className="cmd-input-wrap">
          <Search size={15} color="var(--text-muted)" />
          <input
            ref={inputRef}
            className="cmd-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            placeholder="Jump to session, project, or run command…"
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="cmd-list">
          {items.length === 0 ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-muted)" }}>
              No matching sessions or commands.
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`cmd-item ${idx === cursor ? "active" : ""}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => execute(item)}
              >
                <span className="cmd-item-left">
                  <span style={{ display: "inline-flex", alignItems: "center", width: 16, justifyContent: "center" }}>
                    {item.icon}
                  </span>
                  <span className="tree-name" style={{ fontWeight: 500 }}>
                    {item.label}
                  </span>
                  {item.hint && (
                    <span className="cmd-item-hint">{item.hint}</span>
                  )}
                </span>
                {item.badge && <span className="kbd">{item.badge}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
