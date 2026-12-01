import { Plus, Terminal, X } from "lucide-react";
import type { AgentPreset, Project } from "../generated";

export interface LocalDraftTab {
  id: string;
  projectId: string;
  preset: AgentPreset;
  createdAt: string;
}

interface AgentStageProps {
  project: Project | null;
  tabs: LocalDraftTab[];
  activeTabId: string | null;
  presets: AgentPreset[];
  wsConnected: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onLaunchPreset: (preset: AgentPreset) => void;
}

export function AgentStage({
  project,
  tabs,
  activeTabId,
  presets,
  wsConnected,
  onSelectTab,
  onCloseTab,
  onLaunchPreset,
}: AgentStageProps) {
  const projectTabs = project ? tabs.filter((t) => t.projectId === project.id) : [];
  const activeTab = projectTabs.find((t) => t.id === activeTabId) ?? projectTabs[0] ?? null;

  return (
    <main className="pane pane-agent" aria-label="Agent TUI Stage">
      <div className="tab-strip">
        {projectTabs.map((tab) => {
          const active = activeTab?.id === tab.id;
          return (
            <div
              key={tab.id}
              className={`tab-btn ${active ? "active" : ""}`}
              onClick={() => onSelectTab(tab.id)}
              role="tab"
              aria-selected={active}
            >
              <span className={`dot ${wsConnected ? "dot-ok" : "dot-idle"}`} />
              <span>{tab.preset.name}</span>
              <button
                className="icon-btn"
                style={{ padding: 1 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
                aria-label={`Close ${tab.preset.name}`}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}

        {project && presets[0] && (
          <button
            className="icon-btn"
            style={{ marginLeft: 4 }}
            onClick={() => onLaunchPreset(presets[0])}
            title={`New ${presets[0].name} session`}
          >
            <Plus size={13} />
          </button>
        )}
      </div>

      {!project ? (
        <div className="empty-state">
          <Terminal size={28} />
          <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
            Agent TUI Primary Stage
          </div>
          <div style={{ maxWidth: 380, fontSize: 12 }}>
            Register any local folder (single repo, multi-repo bare worktree folder, or plain
            directory) in the left sidebar to launch Claude Code, Codex CLI, Agy CLI, or Shell
            sessions.
          </div>
        </div>
      ) : !activeTab ? (
        <div className="empty-state">
          <Terminal size={26} color="var(--accent)" />
          <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
            {project.name} — Ready for TUI Agents
          </div>
          <div style={{ fontSize: 12, maxWidth: 420 }}>
            Pick a TUI harness below. Sessions will be owned by <code>harbor-daemon</code> over
            Binary WebSocket PTY streams (Phase 1) so closing the desktop window never kills running
            agents.
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center", marginTop: 6 }}>
            {presets.map((preset) => (
              <button
                key={preset.id}
                className="btn-primary"
                onClick={() => onLaunchPreset(preset)}
              >
                <Terminal size={13} />
                {preset.name}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="terminal-canvas">
          <div className="term-line">
            <span className="term-prompt">harbor</span>{" "}
            <span className="term-muted">session-scaffold</span>{" "}
            <span className="term-ok">● daemon {wsConnected ? "connected" : "offline"}</span>
          </div>
          <div className="term-line">
            <span className="term-muted">project :</span> {project.name} ({project.layout_kind})
          </div>
          <div className="term-line">
            <span className="term-muted">cwd     :</span> {project.root_path}
          </div>
          <div className="term-line">
            <span className="term-muted">command :</span> {activeTab.preset.command}{" "}
            {activeTab.preset.args.join(" ")}
          </div>
          {project.repos.length > 0 && (
            <div className="term-line">
              <span className="term-muted">repos   :</span>{" "}
              {project.repos
                .map(
                  (r) =>
                    `${r.rel_path} [${r.branch ?? "detached"}${r.is_worktree ? ", wt" : ""}]`,
                )
                .join("  ·  ")}
            </div>
          )}

          <div className="term-box">
            <div style={{ color: "var(--text-primary)", fontWeight: 500, marginBottom: 4 }}>
              Phase 0 Foundation Verified — Binary PTY Wiring Next (Phase 1)
            </div>
            <div className="term-muted">
              • Protocol contract synced automatically via <code>ts-rs</code> (
              <code>crates/harbor-protocol</code> → <code>apps/web/src/generated</code>)
              <br />• Real local file tree &amp; file preview are live right now — click any file in
              the Right Sidebar to open the toggleable Preview Stage (<code>⌘E</code> /{" "}
              <code>Ctrl+E</code>).
              <br />• Phase 1 will mount <code>xterm.js</code> WebGL right here, backed by{" "}
              <code>harbor-daemon</code> POSIX PTYs &amp; Binary WebSocket frames.
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
