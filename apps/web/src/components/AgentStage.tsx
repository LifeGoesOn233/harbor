import { Columns2, Cpu, FolderGit2, Plus, Server, Square, Terminal, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentPreset, Project, SessionLocation, SessionSummary } from "../generated";
import type { AppearanceSettings } from "../utils/appearance";
import { sessionDotClass } from "../utils/sessionUi";
import { TerminalPane } from "./TerminalPane";

interface AgentStageProps {
  project: Project | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  secondarySessionId: string | null;
  focusedSessionId: string | null;
  splitMode: boolean;
  appearance: AppearanceSettings;
  presets: AgentPreset[];
  spawnError: string | null;
  onSelectSession: (id: string) => void;
  onSelectSecondary: (id: string | null) => void;
  onFocusSession: (id: string) => void;
  onToggleSplit: () => void;
  onStopSession: (id: string) => void;
  onRestartSession: (session: SessionSummary, resume?: boolean) => void;
  onDeleteSession: (id: string) => void;
  onLaunchPresetAtLocation: (
    preset: AgentPreset,
    location: SessionLocation,
    cwdRel?: string,
  ) => void;
  onLaunchShellInSession: (baseSession: SessionSummary, cwdRel?: string) => void;
  onOpenNewSessionModal: (projectId: string) => void;
  onOpenAddProjectModal: () => void;
}

export function AgentStage({
  project,
  sessions,
  activeSessionId,
  secondarySessionId,
  focusedSessionId,
  splitMode,
  appearance,
  presets,
  spawnError,
  onSelectSession,
  onSelectSecondary,
  onFocusSession,
  onToggleSplit,
  onStopSession,
  onRestartSession,
  onDeleteSession,
  onLaunchPresetAtLocation,
  onLaunchShellInSession,
  onOpenNewSessionModal,
  onOpenAddProjectModal,
}: AgentStageProps) {
  const [selectedCwdRel, setSelectedCwdRel] = useState<string>(".");
  const [selectedLocationId, setSelectedLocationId] = useState<string | null>(null);
  const [mountedSessionIds, setMountedSessionIds] = useState<string[]>([]);

  const projectSessions = project
    ? sessions.filter((s) => s.project_id === project.id)
    : [];
  const primaryId =
    projectSessions.find((s) => s.id === activeSessionId)?.id ??
    projectSessions[0]?.id ??
    null;

  const secondaryId = splitMode
    ? (projectSessions.find((s) => s.id === secondarySessionId && s.id !== primaryId)?.id ??
      projectSessions.find((s) => s.id !== primaryId)?.id ??
      null)
    : null;

  const focusedSession =
    projectSessions.find((s) => s.id === focusedSessionId) ??
    projectSessions.find((s) => s.id === primaryId) ??
    null;

  const activeRepos = focusedSession?.repos ?? [];

  useEffect(() => {
    setSelectedCwdRel(".");
  }, [project?.id, focusedSession?.id]);

  useEffect(() => {
    if (!project || project.locations.length === 0) {
      setSelectedLocationId(null);
      return;
    }
    setSelectedLocationId((curr) =>
      curr && project.locations.some((l) => l.id === curr)
        ? curr
        : project.locations[0].id,
    );
  }, [project]);

  const activeLocation =
    project?.locations.find((l) => l.id === selectedLocationId) ??
    project?.locations[0] ??
    null;

  useEffect(() => {
    setMountedSessionIds((prev) => {
      const aliveIds = new Set(sessions.map((s) => s.id));
      const next = prev.filter((id) => aliveIds.has(id));
      let changed = next.length !== prev.length;

      if (primaryId && aliveIds.has(primaryId) && !next.includes(primaryId)) {
        next.push(primaryId);
        changed = true;
      }
      if (secondaryId && aliveIds.has(secondaryId) && !next.includes(secondaryId)) {
        next.push(secondaryId);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [primaryId, secondaryId, sessions]);

  const pooledSessions = sessions.filter(
    (s) => s.id === primaryId || s.id === secondaryId || mountedSessionIds.includes(s.id),
  );

  const showTerminals = Boolean(project && projectSessions.length > 0);

  return (
    <main className="pane pane-agent" aria-label="Agent TUI Stage">
      <div className="tab-strip">
        <div className="tab-strip-tabs">
          {projectSessions.map((s) => {
            const isPrimary = s.id === primaryId;
            const isSecondary = s.id === secondaryId;
            return (
              <div
                key={s.id}
                tabIndex={0}
                className={`tab-btn ${isPrimary || isSecondary ? "active" : ""}`}
                data-session-id={s.id}
                data-session-state={s.state}
                onClick={() => {
                  if (splitMode && focusedSessionId === secondaryId && s.id !== primaryId) {
                    onSelectSecondary(s.id);
                    onFocusSession(s.id);
                  } else {
                    onSelectSession(s.id);
                    onFocusSession(s.id);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (splitMode && focusedSessionId === secondaryId && s.id !== primaryId) {
                      onSelectSecondary(s.id);
                      onFocusSession(s.id);
                    } else {
                      onSelectSession(s.id);
                      onFocusSession(s.id);
                    }
                  }
                }}
                role="tab"
                aria-selected={isPrimary || isSecondary}
                title={`${s.title} — ${s.command} (${s.cwd})`}
              >
                <span className={`dot ${sessionDotClass(s.state)}`} />
                <span className="tree-name">{s.title}</span>
                {s.kind === "remote_ssh_shell" && <span className="kbd">SSH</span>}
                {s.kind === "remote_node_pty" && <span className="kbd">NODE</span>}
                {isSecondary && <span className="kbd">R</span>}
                <button
                  className="icon-btn tab-close-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteSession(s.id);
                  }}
                  aria-label={`Delete ${s.title}`}
                  title="Delete session"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        {project && (
          <div className="tab-strip-actions">
            {activeRepos.length > 1 && (
              <select
                className="mini-select"
                value={selectedCwdRel}
                onChange={(e) => setSelectedCwdRel(e.target.value)}
                aria-label="Select sub-directory for new Shell"
                title="Sub-directory for new Shell in current session directory"
              >
                <option value=".">cwd: root</option>
                {activeRepos.map((r) => (
                  <option key={r.rel_path} value={r.rel_path}>
                    cwd: {r.rel_path}
                  </option>
                ))}
              </select>
            )}

            {!splitMode &&
              focusedSession &&
              focusedSession.state !== "stopped" &&
              focusedSession.state !== "exited" && (
                <button
                  className="icon-btn"
                  onClick={() => onStopSession(focusedSession.id)}
                  aria-label={`Stop ${focusedSession.title}`}
                  title="Stop process (keep session)"
                >
                  <Square size={9} fill="currentColor" />
                  <span className="tab-action-label">Stop</span>
                </button>
              )}

            {focusedSession && (
              <button
                className="icon-btn"
                onClick={() => onLaunchShellInSession(focusedSession, selectedCwdRel)}
                aria-label="New Shell in current directory"
                title="New Shell in current directory"
              >
                <Plus size={13} />
                <span className="tab-action-label">Shell</span>
              </button>
            )}

            <button
              className="icon-btn"
              onClick={() => onOpenNewSessionModal(project.id)}
              aria-label="New Session"
              title="Launch new Session in this Project"
            >
              <Terminal size={12} />
              <span className="tab-action-label">Session</span>
            </button>

            <button
              className={`icon-btn ${splitMode ? "active" : ""}`}
              onClick={onToggleSplit}
              aria-label="Toggle Split TUI View"
              title="Toggle Split TUI View (2 agents side by side)"
            >
              <Columns2 size={13} />
            </button>
          </div>
        )}
      </div>

      {spawnError && (
        <div style={{ padding: "8px 12px" }}>
          <div className="error-banner">{spawnError}</div>
        </div>
      )}

      <div className="agent-stage-body">
        {!project ? (
          <div className="empty-state">
            <Terminal size={24} />
            <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
              No project selected
            </div>
            <button className="btn-primary" onClick={onOpenAddProjectModal}>
              <Plus size={14} />
              Create Project
            </button>
          </div>
        ) : projectSessions.length === 0 ? (
          <div className="empty-state">
            <Terminal size={24} color="var(--text-muted)" />
            <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
              {project.name}
            </div>

            {project.locations.length > 0 && (
              <div className="location-chips">
                {project.locations.map((loc) => {
                  const selected = loc.id === activeLocation?.id;
                  return (
                    <button
                      key={loc.id}
                      type="button"
                      className={`location-chip ${selected ? "active" : ""}`}
                      onClick={() => setSelectedLocationId(loc.id)}
                      title={loc.root_path}
                    >
                      {loc.node.kind === "ssh" ? (
                        <Server size={12} color="var(--status-warn)" />
                      ) : loc.node.kind === "remote_daemon" ? (
                        <Cpu size={12} color="var(--accent)" />
                      ) : (
                        <FolderGit2 size={12} color="var(--accent)" />
                      )}
                      <span>{loc.label}</span>
                      <span className="preset-cmd" style={{ maxWidth: 180 }}>
                        {loc.root_path}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div
              style={{
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
                justifyContent: "center",
                marginTop: 6,
              }}
            >
              {activeLocation &&
                presets
                  .filter((preset) => activeLocation.node.kind !== "ssh" || preset.id === "shell")
                  .map((preset) => (
                    <button
                      key={preset.id}
                      className="btn-ghost"
                      onClick={() => onLaunchPresetAtLocation(preset, activeLocation)}
                    >
                      <Terminal size={13} />
                      {preset.name}
                    </button>
                  ))}
              <button
                className={activeLocation ? "btn-ghost" : "btn-primary"}
                onClick={() => onOpenNewSessionModal(project.id)}
              >
                <Plus size={13} />
                {activeLocation ? "Custom / Remote Session" : "New Session"}
              </button>
            </div>
          </div>
        ) : null}

        <div
          className={`terminal-grid ${splitMode && secondaryId ? "split" : ""}`}
          style={{ display: showTerminals ? "flex" : "none" }}
        >
          {pooledSessions.map((s) => {
            const isPrimary = Boolean(project) && s.id === primaryId;
            const isSecondary = Boolean(project) && s.id === secondaryId;
            const visible = isPrimary || isSecondary;
            const order = isPrimary ? 0 : isSecondary ? 1 : 2;
            const splitRole =
              splitMode && secondaryId ? (isPrimary ? "left" : isSecondary ? "right" : null) : null;
            const canResume = Boolean(
              presets.find((p) => p.id === s.preset_id)?.resume_args?.length,
            );
            return (
              <TerminalPane
                key={s.id}
                session={s}
                visible={visible}
                appearance={appearance}
                order={order}
                splitRole={splitRole}
                canResume={canResume}
                focused={
                  visible && (focusedSessionId === s.id || (!focusedSessionId && isPrimary))
                }
                onFocus={() => onFocusSession(s.id)}
                onStop={onStopSession}
                onRestart={onRestartSession}
                onDelete={onDeleteSession}
              />
            );
          })}
        </div>
      </div>
    </main>
  );
}
