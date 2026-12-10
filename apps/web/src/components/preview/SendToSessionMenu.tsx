import { ClipboardCopy, Code2, MessageSquarePlus, Send } from "lucide-react";
import { useEffect } from "react";
import type { SessionSummary } from "../../generated";
import { useOverlayStore } from "../../stores/overlayStore";
import { sessionExitCode, useDisplayState } from "../../utils/sessionStatus";
import { SessionStateGlyph } from "../SessionStateBadge";

export interface SendToSessionContextMenuState {
  x: number;
  y: number;
  refString: string;
  selectedText?: string;
  langHint?: string;
}

interface SendToSessionMenuProps {
  menu: SendToSessionContextMenuState | null;
  liveSessions: SessionSummary[];
  defaultSessionId: string | null;
  onSendToSession: (sessionId: string, text: string) => void;
  onAnnotate?: (refString: string) => void;
  onClose: () => void;
}

export function SendToSessionMenu({
  menu,
  liveSessions,
  defaultSessionId,
  onSendToSession,
  onAnnotate,
  onClose,
}: SendToSessionMenuProps) {
  const statusFor = useDisplayState();
  useEffect(() => {
    if (!menu) return;
    const unregisterOverlay = useOverlayStore.getState().registerContextMenu();
    const handleMouseDown = () => onClose();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unregisterOverlay();
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const selectedText = menu.selectedText ?? "";
  const hasSnippet = selectedText.trim().length > 0;
  const snippetText = `${menu.refString}\n\`\`\`${menu.langHint ?? ""}\n${selectedText}\n\`\`\`\n`;

  const defaultSession =
    (defaultSessionId ? liveSessions.find((s) => s.id === defaultSessionId) : null) ??
    liveSessions[0] ??
    null;

  const menuWidth = 250;
  const approxHeight = 140 + liveSessions.length * 28;
  const left = Math.min(menu.x, Math.max(8, window.innerWidth - menuWidth - 8));
  const top = Math.min(menu.y, Math.max(8, window.innerHeight - approxHeight - 8));

  return (
    <div
      className="term-context-menu send-session-menu"
      style={{ left, top }}
      role="menu"
      aria-label="Send to Session Menu"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ctx-menu-header" title={menu.refString}>
        {menu.refString}
      </div>

      {liveSessions.length === 1 && defaultSession && (
        <>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onSendToSession(defaultSession.id, `${menu.refString} `);
              onClose();
            }}
          >
            <span className="ctx-item-label">
              <Send size={12} color="var(--accent)" />
              <span>Send ref to {defaultSession.title}</span>
            </span>
          </button>
          {hasSnippet && (
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                onSendToSession(defaultSession.id, snippetText);
                onClose();
              }}
            >
              <span className="ctx-item-label">
                <Code2 size={12} color="var(--accent)" />
                <span>Send with snippet</span>
              </span>
            </button>
          )}
        </>
      )}

      {liveSessions.length > 1 && defaultSession && (
        <>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onSendToSession(defaultSession.id, `${menu.refString} `);
              onClose();
            }}
          >
            <span className="ctx-item-label">
              <Send size={12} color="var(--accent)" />
              <span>Send to {defaultSession.title}</span>
            </span>
            <span className="kbd">active</span>
          </button>
          {hasSnippet && (
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                onSendToSession(defaultSession.id, snippetText);
                onClose();
              }}
            >
              <span className="ctx-item-label">
                <Code2 size={12} color="var(--accent)" />
                <span>Send code snippet</span>
              </span>
            </button>
          )}
          <div className="term-ctx-sep" />
          <div className="ctx-menu-section">Send to Session</div>
          {liveSessions.map((sess) => {
            const isDefault = sess.id === defaultSession.id;
            return (
              <button
                key={sess.id}
                type="button"
                className="term-ctx-item"
                data-send-session-id={sess.id}
                onClick={() => {
                  onSendToSession(sess.id, `${menu.refString} `);
                  onClose();
                }}
              >
                <span className="ctx-item-label">
                  <SessionStateGlyph state={statusFor(sess)} exitCode={sessionExitCode(sess)} />
                  <span>{sess.title}</span>
                </span>
                <span className="ctx-item-tags">
                  {sess.node.kind === "ssh" && <span className="kbd">SSH</span>}
                  {sess.node.kind === "remote_daemon" && <span className="kbd">NODE</span>}
                  {isDefault && <span className="kbd">active</span>}
                </span>
              </button>
            );
          })}
        </>
      )}

      {liveSessions.length === 0 && (
        <div className="ctx-menu-section">No active session running</div>
      )}

      <div className="term-ctx-sep" />

      {onAnnotate && (
        <button
          type="button"
          className="term-ctx-item"
          onClick={() => {
            onAnnotate(menu.refString);
            onClose();
          }}
        >
          <span className="ctx-item-label">
            <MessageSquarePlus size={12} />
            <span>Add Review Annotation</span>
          </span>
        </button>
      )}

      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          void navigator.clipboard?.writeText(menu.refString).catch(() => {});
          onClose();
        }}
      >
        <span className="ctx-item-label">
          <ClipboardCopy size={12} />
          <span>Copy Reference</span>
        </span>
      </button>

      {hasSnippet && (
        <button
          type="button"
          className="term-ctx-item"
          onClick={() => {
            void navigator.clipboard?.writeText(selectedText).catch(() => {});
            onClose();
          }}
        >
          <span className="ctx-item-label">
            <ClipboardCopy size={12} />
            <span>Copy Selected Text</span>
          </span>
        </button>
      )}
    </div>
  );
}
