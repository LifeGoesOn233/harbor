import { FolderGit2, Folder, Plus, Server, Terminal, Trash2 } from "lucide-react";
import type { AgentPreset, Project } from "../generated";

interface LeftSidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  presets: AgentPreset[];
  onSelectProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onOpenAddModal: () => void;
  onLaunchPreset: (preset: AgentPreset) => void;
  onSelectRemote: (remoteId: string) => void;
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

export function LeftSidebar({
  projects,
  activeProjectId,
  presets,
  onSelectProject,
  onDeleteProject,
  onOpenAddModal,
  onLaunchPreset,
  onSelectRemote,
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
            return (
              <div
                key={project.id}
                className={`project-card ${isSelected ? "selected" : ""}`}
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
                    <span className={`tag ${project.layout_kind === "multi_repo" ? "tag-accent" : ""}`}>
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
            );
          })
        )}

        {activeProject && (
          <>
            <div className="section-label" style={{ marginTop: 14 }}>
              <span>Launch TUI Agent</span>
              <span className="kbd">Phase 1 PTY</span>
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
                  <button
                    key={remote.id}
                    className="preset-item"
                    onClick={() => onSelectRemote(remote.id)}
                    title={`${remote.ssh_host}:${remote.remote_path}`}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Server size={13} color="var(--status-warn)" />
                      <span>{remote.name}</span>
                    </span>
                    <span className="preset-cmd">{remote.ssh_host}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
