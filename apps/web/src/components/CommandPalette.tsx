import {
  Columns2,
  Folder,
  FolderPlus,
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
import { sessionDotClass } from "../utils/sessionUi";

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
  onClose: () => void;
  onSelectProject: (projectId: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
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
  onClose,
  onSelectProject,
  onSelectSession,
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

  useEffect(() => {
    if (open) {
      setQuery("");
      setCursor(0);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const out: CommandItem[] = [];

    for (const s of sessions) {
      const projName = projectMap.get(s.project_id)?.name ?? "Project";
      out.push({
        id: `session:${s.id}`,
        label: s.title,
        hint: `${projName} · ${s.root_path}`,
        badge: s.node.kind === "remote_daemon" ? "NODE" : s.node.kind === "ssh" ? "SSH" : undefined,
        icon: <span className={`dot ${sessionDotClass(s.state)}`} />,
        run: () => onSelectSession(s.project_id, s.id),
      });
    }

    for (const p of projects) {
      out.push({
        id: `project:${p.id}`,
        label: `Switch to ${p.name}`,
        hint: p.locations[0]?.root_path ?? "abstract project",
        icon: <Folder size={14} color="var(--accent)" />,
        run: () => onSelectProject(p.id),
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
        hint: "Register a folder or abstract project group",
        icon: <FolderPlus size={14} />,
        run: onOpenAddProject,
      },
      {
        id: "act:settings",
        label: "Appearance, Font & Zoom Settings",
        hint: "Customize Nerd Font, size, WebGL/DOM renderer",
        badge: "Ctrl+,",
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
        badge: "Ctrl+B",
        icon: <PanelLeft size={14} />,
        run: onToggleLeft,
      },
      {
        id: "act:preview",
        label: "Toggle Preview Stage",
        badge: "Ctrl+E",
        icon: <Terminal size={14} />,
        run: onTogglePreview,
      },
      {
        id: "act:right",
        label: "Toggle Explorer Sidebar",
        badge: "Ctrl+J",
        icon: <PanelRight size={14} />,
        run: onToggleRight,
      },
      {
        id: "act:zoom-in",
        label: "Zoom In",
        badge: "Ctrl+=",
        icon: <ZoomIn size={14} />,
        run: () => onZoomDelta(10),
      },
      {
        id: "act:zoom-out",
        label: "Zoom Out",
        badge: "Ctrl+-",
        icon: <ZoomOut size={14} />,
        run: () => onZoomDelta(-10),
      },
      {
        id: "act:zoom-reset",
        label: "Reset Zoom to 100%",
        badge: "Ctrl+0",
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
    projects,
    sessions,
    query,
    onSelectProject,
    onSelectSession,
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
