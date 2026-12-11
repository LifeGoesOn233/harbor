import { Archive, ArchiveRestore, Pencil, Plus, RotateCcw, X } from "lucide-react";
import type { NodeRef, Project, SessionSummary } from "../../generated";
import {
  displayState,
  isSessionStopped,
  sessionExitCode,
  useDisplayState,
} from "../../utils/sessionStatus";
import { AgentPresetIcon } from "../icons/AgentPresetIcon";
import { SessionStateGlyph, SessionStatePill, sessionStateDescription } from "../SessionStateBadge";

function shortPath(rootPath: string): string {
  const clean = rootPath.replace(/\/+$/, "");
  if (!clean) return "/";
  const parts = clean.split("/");
  return parts.length <= 2 ? clean : parts.slice(-2).join("/");
}

function sessionLocationMeta(s: SessionSummary): { badge: string | null; label: string } {
  if (s.node.kind === "ssh") {
    return { badge: "SSH", label: `${s.node.ssh_host}:${shortPath(s.root_path)}` };
  }
  if (s.node.kind === "remote_daemon") {
    const ep = s.node.endpoint.replace(/^https?:\/\//, "");
    return { badge: "NODE", label: `${ep}:${shortPath(s.root_path)}` };
  }
  return { badge: null, label: shortPath(s.root_path) };
}

export interface SessionRowProps {
  session: SessionSummary;
  projectMap: Map<string, Project>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  showProject?: boolean;
  editing: { kind: "project" | "session"; id: string; value: string } | null;
  onSetEditing: (next: { kind: "project" | "session"; id: string; value: string } | null) => void;
  onCommitRename: (originalValue: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onPinSession?: (projectId: string, sessionId: string) => void;
  onRestartSession: (session: SessionSummary) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenContextMenu: (session: SessionSummary, x: number, y: number) => void;
  onDragStartSession?: (sessionId: string) => void;
  onDragEndWorkbench?: () => void;
}

export function SessionRow({
  session: s,
  projectMap,
  activeProjectId,
  activeSessionId,
  showProject,
  editing,
  onSetEditing,
  onCommitRename,
  onSelectSession,
  onPinSession,
  onRestartSession,
  onArchiveSession,
  onOpenNewSessionModal,
  onDeleteSession,
  onOpenContextMenu,
  onDragStartSession,
  onDragEndWorkbench,
}: SessionRowProps) {
  const statusFor = useDisplayState();
  const locMeta = sessionLocationMeta(s);
  const status = statusFor(s);
  const baseState = displayState(s);
  const exitCode = sessionExitCode(s);
  const isStopped = isSessionStopped(s);
  const projName = showProject ? projectMap.get(s.project_id)?.name : undefined;

  return (
    <div
      role="button"
      tabIndex={0}
      className={`sidebar-session-row ${s.id === activeSessionId ? "active" : ""}`}
      data-session-id={s.id}
      data-session-state={baseState}
      data-session-status={status}
      data-session-archived={s.archived ? "true" : "false"}
      draggable={editing?.id !== s.id && !s.archived && s.project_id === activeProjectId}
      onDragStart={(e) => {
        if (editing?.id === s.id || s.archived || s.project_id !== activeProjectId) return;
        e.dataTransfer.effectAllowed = "copyMove";
        e.dataTransfer.setData("text/plain", `session:${s.id}`);
        onDragStartSession?.(s.id);
      }}
      onDragEnd={() => onDragEndWorkbench?.()}
      onClick={() => onSelectSession(s.project_id, s.id)}
      onDoubleClick={(e) => {
        if (editing?.id === s.id) return;
        e.stopPropagation();
        onPinSession?.(s.project_id, s.id);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenContextMenu(s, e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelectSession(s.project_id, s.id);
        }
      }}
      title={`${s.title} — ${s.root_path}\n${sessionStateDescription(s, status)}`}
    >
      <div className="sidebar-session-top">
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            flex: "1 1 auto",
          }}
        >
          <SessionStateGlyph state={status} exitCode={exitCode} />
          {editing?.kind === "session" && editing.id === s.id ? (
            <input
              className="inline-rename-input"
              value={editing.value}
              autoFocus
              aria-label={`Rename session ${s.title}`}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) =>
                onSetEditing({
                  kind: "session",
                  id: s.id,
                  value: e.target.value,
                })
              }
              onBlur={() => onCommitRename(s.title)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitRename(s.title);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onSetEditing(null);
                }
              }}
            />
          ) : (
            <span className="tree-name">{s.title}</span>
          )}
          {locMeta.badge && <span className="kbd">{locMeta.badge}</span>}
        </span>
        <span className="session-state-pill-wrap">
          <SessionStatePill state={status} exitCode={exitCode} />
        </span>
        <span className="row-action-tray">
          <button
            className="icon-btn row-action-btn"
            style={{ padding: 2 }}
            aria-label={`Rename session ${s.title}`}
            title="Rename session"
            onClick={(e) => {
              e.stopPropagation();
              onSetEditing({ kind: "session", id: s.id, value: s.title });
            }}
          >
            <Pencil size={10} />
          </button>
          {isStopped && (
            <button
              className="icon-btn row-action-btn"
              style={{ padding: 2 }}
              aria-label={`Restart ${s.title}`}
              title="Restart session"
              onClick={(e) => {
                e.stopPropagation();
                onRestartSession(s);
              }}
            >
              <RotateCcw size={11} />
            </button>
          )}
          <button
            className="icon-btn row-action-btn"
            style={{ padding: 2 }}
            aria-label={s.archived ? `Unarchive ${s.title}` : `Archive ${s.title}`}
            title={s.archived ? "Restore from archive" : "Archive session (keeps files browsable)"}
            onClick={(e) => {
              e.stopPropagation();
              onArchiveSession(s.id, !s.archived);
            }}
          >
            {s.archived ? <ArchiveRestore size={11} /> : <Archive size={11} />}
          </button>
          {!s.archived && (
            <button
              className="icon-btn row-action-btn"
              style={{ padding: 2 }}
              aria-label={`New session in ${s.root_path}`}
              title="New session in same directory"
              onClick={(e) => {
                e.stopPropagation();
                onOpenNewSessionModal(s.project_id, s.node, s.root_path);
              }}
            >
              <Plus size={11} />
            </button>
          )}
          <button
            className="icon-btn row-action-btn danger"
            style={{ padding: 2 }}
            aria-label={`Delete session ${s.title}`}
            title="Delete session"
            onClick={(e) => {
              e.stopPropagation();
              onDeleteSession(s.id);
            }}
          >
            <X size={11} />
          </button>
        </span>
      </div>
      <div className="sidebar-session-meta" style={{ display: "flex", alignItems: "center", gap: 5 }}>
        <AgentPresetIcon presetId={s.preset_id} size={11} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {projName ? `${projName} · ${locMeta.label}` : locMeta.label}
        </span>
      </div>
    </div>
  );
}
