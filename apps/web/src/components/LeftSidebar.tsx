import { Folder, FolderGit2, Plus, Server, Terminal, Trash2, X } from "lucide-react";
import type { AgentPreset, Project, RemoteTarget, SessionSummary } from "../generated";

interface LeftSidebarProps {
  projects: Project[];
  sessions: SessionSummary[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  presets: AgentPreset[];
  onSelectProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onKillSession: (sessionId: string) => void;
  onOpenAddModal: () => void;
  onLaunchPreset: (preset: AgentPreset) => void;
  onSelectRemote: (remoteId: string) => void;
  onLaunchRemoteShell: (remote: RemoteTarget) => void;
}

function layoutBadge(project: Project): string {
  if (project.layout_kind === "multi_repo") {
    return `${project.repos.length} repos`;
  }
  if (project.layout_kind === "single_repo") {
    return project.repos[0]?.branch ?? "git";
  }
  return "dir";
}

function sessionDotClass(state: SessionSummary["state"]): string {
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

export function LeftSidebar({
  projects,
  sessions,
  activeProjectId,
  activeSessionId,
  presets,
  onSelectProject,
  onDeleteProject,
  onSelectSession,
  onKillSession,
  onOpenAddModal,
  onLaunchPreset,
  onSelectRemote,
  onLaunchRemoteShell,
}: LeftSidebarProps) {
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  return (
    <aside className="pane" aria-label="Projects and Sessions">
      <div className="pane-header">
        <span>Projects</span>
        <button className="icon-btn" onClick={onOpenAddModal} title="Register Project Folder">
          <Plus size={14} />
          Add
        </button>
      </div>

      <div className="pane-body">
        {projects.length === 0 ? (
          <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
            <FolderGit2 size={24} />
            <div>No projects docked yet.</div>
            <button className="btn-primary" onClick={onOpenAddModal}>
              <Plus size={14} />
              Register Local Folder
            </button>
          </div>
        ) : (
          projects.map((project) => {
            const isSelected = project.id === activeProjectId;
            const projectSessions = sessions.filter((s) => s.project_id === project.id);
            return (
              <div key={project.id} style={{ marginBottom: 6 }}>
                <div
                  className={`project-card ${isSelected ? "selected" : ""}`}
                  style={{ marginBottom: 2 }}
                  data-project-id={project.id}
                  onClick={() => onSelectProject(project.id)}
                >
                  <div className="project-row">
                    <div className="project-title">
                      {project.repos.length > 0 ? (
                        <FolderGit2 size={14} color="var(--accent)" />
                      ) : (
                        <Folder size={14} color="var(--text-secondary)" />
                      )}
                      <span>{project.name}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span
                        className={`tag ${project.layout_kind === "multi_repo" ? "tag-accent" : ""}`}
                      >
                        {layoutBadge(project)}
                      </span>
                      <button
                        className="icon-btn"
                        style={{ padding: 2 }}
                        title="Unregister project"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteProject(project.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="project-path" title={project.root_path}>
                    {project.root_path}
                  </div>
                </div>

                {projectSessions.length > 0 && (
                  <div className="sidebar-sessions">
                    {projectSessions.map((s) => (
                      <div
                        key={s.id}
                        className={`sidebar-session-row ${s.id === activeSessionId ? "active" : ""}`}
                        data-session-id={s.id}
                        data-session-state={s.state}
                        onClick={() => onSelectSession(project.id, s.id)}
                        title={`${s.title} (${s.state}) — ${s.command}`}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <span className={`dot ${sessionDotClass(s.state)}`} />
                          <span className="tree-name">{s.title}</span>
                          {s.kind === "remote_ssh_shell" && <span className="kbd">SSH</span>}
                        </span>
                        <button
                          className="icon-btn"
                          style={{ padding: 2 }}
                          title="Terminate session"
                          onClick={(e) => {
                            e.stopPropagation();
                            onKillSession(s.id);
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}

        {activeProject && (
          <>
            <div className="section-label" style={{ marginTop: 14 }}>
              <span>Launch TUI Agent</span>
              <span className="tag">PTY</span>
            </div>
            <div className="preset-list">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  className="preset-item"
                  onClick={() => onLaunchPreset(preset)}
                  title={preset.description}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Terminal size={13} color="var(--accent)" />
                    <span>{preset.name}</span>
                  </span>
                  <span className="preset-cmd">{preset.command}</span>
                </button>
              ))}
            </div>

            <div className="section-label" style={{ marginTop: 14 }}>
              <span>Remote Targets (SSH)</span>
              <span className="tag">{activeProject.remotes.length}</span>
            </div>
            {activeProject.remotes.length === 0 ? (
              <div style={{ padding: "4px 8px", fontSize: 11.5, color: "var(--text-muted)" }}>
                Add <code>[[remotes]]</code> in <code>.harbor.toml</code> to attach SSH/SFTP hosts.
              </div>
            ) : (
              <div className="preset-list">
                {activeProject.remotes.map((remote) => (
                  <div
                    key={remote.id}
                    className="preset-item"
                    onClick={() => onSelectRemote(remote.id)}
                    title={`Inspect SFTP files at ${remote.ssh_host}:${remote.remote_path}`}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectRemote(remote.id);
                      }
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <Server size={13} color="var(--status-warn)" />
                      <span className="tree-name">{remote.name}</span>
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <span className="preset-cmd">{remote.ssh_host}</span>
                      <button
                        className="icon-btn"
                        style={{ padding: "1px 5px", fontSize: 10.5 }}
                        title={`Open SSH Shell on ${remote.ssh_host}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onLaunchRemoteShell(remote);
                        }}
                      >
                        SSH
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
