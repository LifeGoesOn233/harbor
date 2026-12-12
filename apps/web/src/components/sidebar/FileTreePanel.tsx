import { ChevronDown, ChevronRight, Send } from "lucide-react";
import type { FsEntry, SessionSummary } from "../../generated";
import { FileTypeIcon, FolderTypeIcon } from "../icons/FileTypeIcon";

interface FileTreePanelProps {
  session: SessionSummary;
  supportsFsList: boolean;
  isStopped: boolean;
  fsError: string | null;
  loadingRoot: boolean;
  dirMap: Record<string, FsEntry[]>;
  expanded: Record<string, boolean>;
  activeFilePath: string | null;
  onToggleDir: (relPath: string) => void;
  onSelectFile: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => void;
  onQuickPasteRef: (relPath: string) => void;
  onOpenFileMenu: (x: number, y: number, relPath: string, isDirectory: boolean) => void;
  onDragStartFile?: (sessionId: string, relPath: string) => void;
  onDragEndWorkbench?: () => void;
}

export function FileTreePanel({
  session,
  supportsFsList,
  isStopped,
  fsError,
  loadingRoot,
  dirMap,
  expanded,
  activeFilePath,
  onToggleDir,
  onSelectFile,
  onQuickPasteRef,
  onOpenFileMenu,
  onDragStartFile,
  onDragEndWorkbench,
}: FileTreePanelProps) {
  if (!supportsFsList) {
    return (
      <div
        data-testid="fs-unsupported-state"
        style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
      >
        File browsing is not supported for this session.
      </div>
    );
  }
  if (fsError) {
    return <div className="error-banner">{fsError}</div>;
  }
  if (loadingRoot && !dirMap[""]) {
    return (
      <div style={{ padding: 10, color: "var(--text-muted)" }}>
        {session.node.kind === "ssh"
          ? `Connecting Harbor Node (${session.node.ssh_host})…`
          : session.node.kind === "remote_daemon"
            ? "Connecting Harbor Node…"
            : "Scanning directory…"}
      </div>
    );
  }

  const renderTree = (parentRel: string, depth: number) => {
    const entries = dirMap[parentRel] ?? [];
    return entries.map((entry) => {
      const isOpen = Boolean(expanded[entry.rel_path]);
      const isActive = activeFilePath === entry.rel_path;
      return (
        <div key={entry.rel_path}>
          <div className="tree-row-wrap">
            <button
              className={`tree-row ${isActive ? "active" : ""}`}
              style={{ paddingLeft: 6 + depth * 14, flex: 1 }}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenFileMenu(e.clientX, e.clientY, entry.rel_path, entry.is_dir);
              }}
              draggable={!entry.is_dir}
              onDragStart={(e) => {
                if (entry.is_dir) return;
                e.dataTransfer.effectAllowed = "copyMove";
                e.dataTransfer.setData("text/plain", `file:${session.id}:${entry.rel_path}`);
                onDragStartFile?.(session.id, entry.rel_path);
              }}
              onDragEnd={() => onDragEndWorkbench?.()}
              onClick={() => {
                if (entry.is_dir) {
                  onToggleDir(entry.rel_path);
                } else {
                  onSelectFile(entry.rel_path);
                }
              }}
              onDoubleClick={() => {
                if (!entry.is_dir) {
                  onSelectFile(entry.rel_path, { pin: true });
                }
              }}
              title={entry.rel_path}
            >
              {entry.is_dir ? (
                <>
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <FolderTypeIcon name={entry.name} open={isOpen} size={13} />
                </>
              ) : (
                <>
                  <span style={{ width: 12, display: "inline-block" }} />
                  <FileTypeIcon path={entry.rel_path} size={13} />
                </>
              )}
              <span className="tree-name">{entry.name}</span>
            </button>
            {!isStopped && (
              <button
                className="tree-quick-send"
                onClick={() => onQuickPasteRef(entry.rel_path)}
                aria-label={`Paste @${entry.rel_path} to active TUI`}
                title={`Paste @${entry.rel_path} to active TUI`}
              >
                <Send size={10} />
              </button>
            )}
          </div>
          {entry.is_dir && isOpen && renderTree(entry.rel_path, depth + 1)}
        </div>
      );
    });
  };

  return <>{renderTree("", 0)}</>;
}
