import { Columns2, Plus, Square, Terminal, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentPreset, Project, SessionSummary } from "../generated";
import { TerminalPane } from "./TerminalPane";

interface AgentStageProps {
  project: Project | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  secondarySessionId: string | null;
  focusedSessionId: string | null;
  splitMode: boolean;
  presets: AgentPreset[];
  spawnError: string | null;
  onSelectSession: (id: string) => void;
  onSelectSecondary: (id: string | null) => void;
  onFocusSession: (id: string) => void;
  onToggleSplit: () => void;
  onKillSession: (id: string) => void;
  onLaunchPreset: (preset: AgentPreset, cwdRel?: string) => void;
  onRestartSession: (session: SessionSummary) => void;
}

function stateDotClass(state: SessionSummary["state"]): string {
  switch (state) {
    case "working":
      return "dot-ok dot-pulse";
    case "waiting_approval":
      return "dot-warn dot-pulse";
    case "done":
      return "dot-done";
    case "exited":
      return "dot-err";
    default:
      return "dot-idle";
  }
}

export function AgentStage({
  project,
  sessions,
  activeSessionId,
  secondarySessionId,
  focusedSessionId,
  splitMode,
  presets,
  spawnError,
  onSelectSession,
  onSelectSecondary,
  onFocusSession,
  onToggleSplit,
  onKillSession,
  onLaunchPreset,
  onRestartSession,
}: AgentStageProps) {
  const [selectedCwdRel, setSelectedCwdRel] = useState<string>(".");
  const [mountedSessionIds, setMountedSessionIds] = useState<string[]>([]);

  useEffect(() => {
    setSelectedCwdRel(".");
  }, [project?.id]);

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
                role="tab"
                aria-selected={isPrimary || isSecondary}
                title={`${s.title} — ${s.command} (${s.cwd})`}
              >
                <span className={`dot ${stateDotClass(s.state)}`} />
                <span>{s.title}</span>
                {isSecondary && <span className="kbd">R</span>}
                <button
                  className="icon-btn"
                  style={{ padding: 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onKillSession(s.id);
                  }}
                  aria-label={`Terminate ${s.title}`}
                  title="Terminate session"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        {project && (
          <div className="tab-strip-actions">
            {project.repos.length > 1 && (
              <select
                className="mini-select"
                value={selectedCwdRel}
                onChange={(e) => setSelectedCwdRel(e.target.value)}
                title="Working directory for newly launched sessions"
              >
                <option value=".">cwd: project root</option>
                {project.repos.map((r) => (
                  <option key={r.rel_path} value={r.rel_path}>
                    cwd: {r.rel_path}
                  </option>
                ))}
              </select>
            )}

            <button
              className="icon-btn"
              onClick={() => {
                const shellPreset = presets.find((p) => p.id === "shell") ?? presets[0];
                if (shellPreset) onLaunchPreset(shellPreset, selectedCwdRel);
              }}
              title="New Shell session"
            >
              <Plus size={13} />
              Shell
            </button>

            <button
              className={`icon-btn ${splitMode ? "active" : ""}`}
              onClick={onToggleSplit}
              title="Toggle Split TUI View (2 agents side by side)"
            >
              {splitMode ? <Columns2 size={13} /> : <Square size={13} />}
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
            <Terminal size={28} />
            <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
              Agent TUI Primary Stage
            </div>
            <div style={{ maxWidth: 400, fontSize: 12 }}>
              Register any local folder (single repo, multi-repo bare worktree folder, or plain
              directory) in the left sidebar to launch Claude Code, Codex CLI, Agy CLI, or POSIX
              Shell sessions.
            </div>
          </div>
        ) : projectSessions.length === 0 ? (
          <div className="empty-state">
            <Terminal size={26} color="var(--accent)" />
            <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
              {project.name} — Launch a Live TUI Session
            </div>
            <div style={{ fontSize: 12, maxWidth: 440 }}>
              Every TUI runs in a real POSIX PTY owned by <code>harbor-daemon</code>. Closing or
              reloading Harbor never interrupts running agents.
            </div>
            <div
              style={{
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
                justifyContent: "center",
                marginTop: 6,
              }}
            >
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  className="btn-primary"
                  onClick={() => onLaunchPreset(preset, selectedCwdRel)}
                >
                  <Terminal size={13} />
                  {preset.name}
                </button>
              ))}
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
            return (
              <TerminalPane
                key={s.id}
                session={s}
                visible={visible}
                order={order}
                splitRole={splitRole}
                focused={
                  visible && (focusedSessionId === s.id || (!focusedSessionId && isPrimary))
                }
                onFocus={() => onFocusSession(s.id)}
                onRestart={onRestartSession}
                onKill={onKillSession}
              />
            );
          })}
        </div>
      </div>
    </main>
  );
}
