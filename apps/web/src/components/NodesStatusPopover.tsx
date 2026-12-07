import { Activity, Radio, X } from "lucide-react";
import { useEffect } from "react";
import type { RuntimeStatusResponse } from "../generated";

interface NodesStatusPopoverProps {
  open: boolean;
  runtimeStatus: RuntimeStatusResponse | null;
  onClose: () => void;
}

export function NodesStatusPopover({
  open,
  runtimeStatus,
  onClose,
}: NodesStatusPopoverProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const nodes = runtimeStatus?.nodes ?? [];
  const sshHosts = runtimeStatus?.active_ssh_hosts ?? [];
  const activeForwards = runtimeStatus?.active_forward_count ?? 0;

  return (
    <div
      className="status-popover status-popover-left"
      role="dialog"
      aria-label="Nodes and SSH Runtime"
      data-testid="nodes-status-popover"
    >
      <div className="status-popover-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
          <Activity size={12} color="var(--accent)" />
          Remote Nodes & Tunnels
        </span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <X size={12} />
        </button>
      </div>

      <div className="status-popover-section">
        <div className="status-popover-label">Harbor Nodes ({nodes.length})</div>
        {nodes.length === 0 ? (
          <div className="status-popover-empty">
            No remote Harbor Node connections active yet.
          </div>
        ) : (
          <div className="daemon-profile-list">
            {nodes.map((node) => (
              <div key={node.endpoint} className="node-status-card">
                <div className="daemon-summary-row">
                  <span className={`dot ${node.connected ? "dot-ok" : "dot-err"}`} />
                  <span className="daemon-profile-name" style={{ flex: 1 }}>
                    {node.endpoint.replace(/^https?:\/\//, "")}
                  </span>
                  <span className={`status-popover-badge ${node.connected ? "ok" : "err"}`}>
                    {node.live_session_count}/{node.session_count} live
                  </span>
                </div>
                {node.last_error && (
                  <div className="status-popover-hint err">{node.last_error}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {(sshHosts.length > 0 || activeForwards > 0) && (
        <div className="status-popover-section">
          <div className="status-popover-label">
            Active SSH & Port Forwards ({activeForwards})
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {sshHosts.map((host) => (
              <span key={host} className="tag" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Radio size={10} color="var(--status-ok)" />
                {host}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
