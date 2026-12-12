import { FileSearch, FolderTree, GitBranch, Globe, Plus, Search, Settings } from "lucide-react";
import { memo } from "react";
import { useOverlayStore } from "../../stores/overlayStore";
import { useActiveProject } from "../../stores/workbenchSelectors";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { formatShortcut } from "../../utils/shortcuts";

export const ActivityRail = memo(function ActivityRail() {
  const activeProject = useActiveProject();
  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const showLeft = useWorkbenchStore((s) => s.showLeft);
  const showRight = useWorkbenchStore((s) => s.showRight);
  const rightRequestedTab = useWorkbenchStore((s) => s.rightRequestedTab);
  const setActiveSurface = useWorkbenchStore((s) => s.setActiveSurface);
  const toggleLeftSidebar = useWorkbenchStore((s) => s.toggleLeftSidebar);
  const openRightGitTab = useWorkbenchStore((s) => s.openRightGitTab);

  const activeModal = useOverlayStore((s) => s.activeModal);
  const openCommandPalette = useOverlayStore((s) => s.openCommandPalette);
  const openQuickOpen = useOverlayStore((s) => s.openQuickOpen);
  const openNewSession = useOverlayStore((s) => s.openNewSession);
  const openCreateProject = useOverlayStore((s) => s.openCreateProject);
  const openSettings = useOverlayStore((s) => s.openSettings);

  return (
    <nav className="activity-rail" aria-label="Workspace Rail">
      <button
        type="button"
        className={`rail-btn ${showLeft ? "active" : ""}`}
        onClick={toggleLeftSidebar}
        aria-label="Toggle Projects and Sessions sidebar"
        title={
          formatShortcut("toggleLeftSidebar")
            ? `Projects & Sessions (${formatShortcut("toggleLeftSidebar")})`
            : "Projects & Sessions"
        }
      >
        <FolderTree size={16} />
      </button>
      <button
        type="button"
        className={`rail-btn ${activeSurface === "global" ? "active" : ""}`}
        aria-pressed={activeSurface === "global"}
        onClick={() => setActiveSurface(activeSurface === "global" ? "project" : "global")}
        aria-label="Global Workspace Surface"
        title={
          activeSurface === "global"
            ? "Return to Project Workspace"
            : "Open Global Workspace (Cross-Project Surface)"
        }
      >
        <Globe size={16} />
      </button>
      <button
        type="button"
        className={`rail-btn ${activeModal === "cmdPalette" ? "active" : ""}`}
        onClick={openCommandPalette}
        aria-label="Open Command Palette"
        title={`Command Palette (${formatShortcut("commandPalette")})`}
      >
        <Search size={16} />
      </button>
      <button
        type="button"
        className={`rail-btn ${activeModal === "quickOpen" ? "active" : ""}`}
        onClick={() => openQuickOpen("files")}
        aria-label="Quick Open Files and Search"
        title={`Quick Open & Search (${formatShortcut("quickOpen")})`}
      >
        <FileSearch size={16} />
      </button>
      <button
        type="button"
        className={`rail-btn ${showRight && rightRequestedTab?.tab === "git" ? "active" : ""}`}
        onClick={openRightGitTab}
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
            openNewSession({ projectId: activeProject.id });
          } else {
            openCreateProject();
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
        className={`rail-btn ${activeModal === "settings" ? "active" : ""}`}
        onClick={() => openSettings("appearance")}
        aria-label="Appearance, Font and Shortcuts Settings"
        title={`Appearance, Font & Shortcuts (${formatShortcut("settings")})`}
      >
        <Settings size={16} />
      </button>
    </nav>
  );
});
