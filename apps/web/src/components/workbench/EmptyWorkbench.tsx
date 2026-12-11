import { Cpu, FolderGit2, Plus, Server, Terminal } from "lucide-react";
import type { AgentPreset, Project, SessionLocation } from "../../generated";
import { AgentPresetIcon } from "../icons/AgentPresetIcon";

interface EmptyWorkbenchProps {
  project: Project | null;
  activeLocation: SessionLocation | null;
  presets: AgentPreset[];
  onSelectLocation: (locationId: string) => void;
  onLaunchPresetAtLocation: (
    preset: AgentPreset,
    location: SessionLocation,
    cwdRel?: string,
  ) => void;
  onOpenNewSessionModal: (projectId: string) => void;
  onOpenAddProjectModal: () => void;
}

export function EmptyWorkbench({
  project,
  activeLocation,
  presets,
  onSelectLocation,
  onLaunchPresetAtLocation,
  onOpenNewSessionModal,
  onOpenAddProjectModal,
}: EmptyWorkbenchProps) {
  if (!project) {
    return (
      <div className="empty-state">
        <Terminal size={24} />
        <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
          No project selected
        </div>
        <div style={{ fontSize: "var(--ui-text-12)", color: "var(--text-muted)" }}>
          Create a project or click/drag a session from the sidebar.
        </div>
        <button className="btn-primary" onClick={onOpenAddProjectModal}>
          <Plus size={14} />
          Create Project
        </button>
      </div>
    );
  }

  return (
    <div className="empty-state">
      <Terminal size={24} color="var(--text-muted)" />
      <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
        {project.name}
      </div>
      <div style={{ fontSize: "var(--ui-text-12)", color: "var(--text-muted)" }}>
        Click or drag any session from the sidebar, or launch a new one below.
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
                onClick={() => onSelectLocation(loc.id)}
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
          presets.map((preset) => (
            <button
              key={preset.id}
              className="btn-ghost"
              onClick={() => onLaunchPresetAtLocation(preset, activeLocation)}
            >
              <AgentPresetIcon presetId={preset.id} size={13} />
              {preset.name}
            </button>
          ))}
        <button
          className={activeLocation ? "btn-ghost" : "btn-primary"}
          onClick={() => onOpenNewSessionModal(project.id)}
        >
          <Plus size={13} />
          New Session
        </button>
      </div>
    </div>
  );
}
