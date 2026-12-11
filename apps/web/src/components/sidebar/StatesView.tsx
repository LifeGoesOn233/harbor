import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { NodeRef, Project, SessionSummary } from "../../generated";
import { useDisplayState, type DisplayState } from "../../utils/sessionStatus";
import { SessionRow } from "./SessionRow";

interface StateGroupDef {
  id: "needs_input" | "working" | "done" | "idle" | "ended" | "offline";
  label: string;
  states: DisplayState[];
  dotClass: string;
}

const STATE_GROUPS: readonly StateGroupDef[] = [
  {
    id: "needs_input",
    label: "Needs attention",
    states: ["waiting_approval", "needs_input", "blocked"],
    dotClass: "dot-warn",
  },
  {
    id: "working",
    label: "Working",
    states: ["working"],
    dotClass: "dot-working",
  },
  {
    id: "done",
    label: "Turn ended",
    states: ["done", "failed", "interrupted"],
    dotClass: "dot-done",
  },
  {
    id: "idle",
    label: "Idle / Running",
    states: ["idle", "running"],
    dotClass: "dot-idle",
  },
  {
    id: "ended",
    label: "Process ended",
    states: ["stopped", "exited"],
    dotClass: "dot-idle",
  },
  {
    id: "offline",
    label: "Disconnected",
    states: ["offline"],
    dotClass: "dot-idle",
  },
];

interface StatesViewProps {
  activeSessions: SessionSummary[];
  projectMap: Map<string, Project>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  editing: { kind: "project" | "session"; id: string; value: string } | null;
  onSetEditing: (next: { kind: "project" | "session"; id: string; value: string } | null) => void;
  onCommitRename: (originalValue: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onPinSession?: (projectId: string, sessionId: string) => void;
  onRestartSession: (session: SessionSummary) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenSessionContextMenu: (session: SessionSummary, x: number, y: number) => void;
  onDragStartSession?: (sessionId: string) => void;
  onDragEndWorkbench?: () => void;
}

export function StatesView({
  activeSessions,
  projectMap,
  activeProjectId,
  activeSessionId,
  editing,
  onSetEditing,
  onCommitRename,
  onSelectSession,
  onPinSession,
  onRestartSession,
  onArchiveSession,
  onOpenNewSessionModal,
  onDeleteSession,
  onOpenSessionContextMenu,
  onDragStartSession,
  onDragEndWorkbench,
}: StatesViewProps) {
  const statusFor = useDisplayState();
  const [collapsedStateGroups, setCollapsedStateGroups] = useState<Record<string, boolean>>({});

  if (activeSessions.length === 0) {
    return (
      <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
        <div>No active sessions</div>
      </div>
    );
  }

  return (
    <div className="state-view-list">
      {STATE_GROUPS.map((group) => {
        const items = activeSessions.filter((s) => group.states.includes(statusFor(s)));
        if (items.length === 0) return null;
        const isGroupCollapsed = Boolean(collapsedStateGroups[group.id]);
        return (
          <div key={group.id} className="state-group" data-state-group={group.id}>
            <button
              type="button"
              className="state-group-header"
              onClick={() =>
                setCollapsedStateGroups((prev) => ({
                  ...prev,
                  [group.id]: !isGroupCollapsed,
                }))
              }
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {isGroupCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <span className={`dot ${group.dotClass}`} />
                <span>{group.label}</span>
              </span>
              <span className="tag">{items.length}</span>
            </button>
            {!isGroupCollapsed && (
              <div className="state-group-items">
                {items.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    projectMap={projectMap}
                    activeProjectId={activeProjectId}
                    activeSessionId={activeSessionId}
                    showProject
                    editing={editing}
                    onSetEditing={onSetEditing}
                    onCommitRename={onCommitRename}
                    onSelectSession={onSelectSession}
                    onPinSession={onPinSession}
                    onRestartSession={onRestartSession}
                    onArchiveSession={onArchiveSession}
                    onOpenNewSessionModal={onOpenNewSessionModal}
                    onDeleteSession={onDeleteSession}
                    onOpenContextMenu={onOpenSessionContextMenu}
                    onDragStartSession={onDragStartSession}
                    onDragEndWorkbench={onDragEndWorkbench}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
