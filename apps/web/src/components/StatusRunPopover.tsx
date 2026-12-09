import { ExternalLink, Play, Square, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { harborApi } from "../api/client";
import type { CommandSpec, PortForwardStatus, SessionSummary } from "../generated";

interface StatusRunPopoverProps {
  open: boolean;
  session: SessionSummary;
  forwardsRevision: number;
  onClose: () => void;
  onRunCommand: (session: SessionSummary, cmd: CommandSpec) => void;
  onTailLog: (session: SessionSummary, logPath: string) => void;
}

export function StatusRunPopover({
  open,
  session,
  forwardsRevision,
  onClose,
  onRunCommand,
  onTailLog,
}: StatusRunPopoverProps) {
  const [forwards, setForwards] = useState<PortForwardStatus[]>([]);
  const [forwardBusy, setForwardBusy] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  const [tailPath, setTailPath] = useState("app.log");

  const supportsForwards = session.capabilities.forwards;
  const sshHost =
    session.node.kind === "ssh" ? session.node.ssh_host : (session.forward_ssh_host ?? "");

  const loadForwards = useCallback(async () => {
    if (!supportsForwards) {
      setForwards([]);
      return;
    }
    setForwardError(null);
    try {
      const list = await harborApi.listSessionForwards(session.id);
      setForwards(list);
    } catch (err) {
      setForwardError(err instanceof Error ? err.message : String(err));
    }
  }, [session.id, supportsForwards]);

  useEffect(() => {
    if (open && supportsForwards) {
      void loadForwards();
    }
  }, [open, supportsForwards, forwardsRevision, loadForwards]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleToggleForward = async (spec: PortForwardStatus) => {
    setForwardBusy(spec.name);
    setForwardError(null);
    try {
      if (spec.active) {
        await harborApi.stopSessionForward(session.id, spec.name);
      } else {
        await harborApi.startSessionForward(session.id, spec.name);
      }
      await loadForwards();
    } catch (err) {
      setForwardError(err instanceof Error ? err.message : String(err));
    } finally {
      setForwardBusy(null);
    }
  };

  return (
    <div className="status-popover" role="dialog" aria-label="Forwards and Commands">
      <div className="status-popover-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
          <Terminal size={12} color="var(--accent)" />
          {supportsForwards ? (sshHost ? `SSH Tools · ${sshHost}` : "Forwards & Commands") : "Directory Commands"}
        </span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <X size={12} />
        </button>
      </div>

      {session.commands.length > 0 && (
        <div className="status-popover-section">
          <div className="section-label">
            <span>Commands (.harbor.toml)</span>
          </div>
          {session.commands.map((c) => (
            <button
              key={c.name}
              type="button"
              className="repo-card"
              style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
              onClick={() => {
                onRunCommand(session, c);
                onClose();
              }}
            >
              <div className="project-row">
                <span style={{ fontWeight: 500 }}>{c.name}</span>
                <Play size={11} color="var(--text-muted)" />
              </div>
              <div className="project-path">{c.cmd}</div>
            </button>
          ))}
        </div>
      )}

      {supportsForwards && (
        <div className="status-popover-section">
          <div className="section-label">
            <span>Port Forwards</span>
          </div>
          {forwardError && <div className="error-banner">{forwardError}</div>}
          {session.forwards.length === 0 ? (
            <div style={{ fontSize: "var(--ui-text-11-5)", color: "var(--text-muted)", padding: "2px 4px" }}>
              No port forwards configured
            </div>
          ) : (
            session.forwards.map((spec) => {
              const live = forwards.find((f) => f.name === spec.name);
              const active = live?.active ?? false;
              const busy = forwardBusy === spec.name;
              return (
                <div key={spec.name} className="repo-card">
                  <div className="project-row">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span className={`dot ${active ? "dot-ok dot-pulse" : "dot-idle"}`} />
                      <span style={{ fontWeight: 500 }}>{spec.name}</span>
                    </span>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {active && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ padding: "2px 6px", fontSize: "var(--ui-text-11)" }}
                          onClick={() =>
                            window.open(
                              `http://127.0.0.1:${spec.local_port}`,
                              "_blank",
                              "noopener,noreferrer",
                            )
                          }
                        >
                          <ExternalLink size={10} />
                          Open
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ padding: "2px 6px", fontSize: "var(--ui-text-11)" }}
                        disabled={busy}
                        onClick={() =>
                          void handleToggleForward(
                            live ?? {
                              project_id: session.project_id,
                              session_id: session.id,
                              target_key: `${sshHost}:${session.root_path}`,
                              name: spec.name,
                              local_port: spec.local_port,
                              remote_port: spec.remote_port,
                              active: false,
                              error: null,
                            },
                          )
                        }
                      >
                        {active ? <Square size={10} /> : <Play size={10} />}
                        {busy ? "…" : active ? "Stop" : "Start"}
                      </button>
                    </div>
                  </div>
                  <div className="project-path">
                    127.0.0.1:{spec.local_port} → {sshHost}:{spec.remote_port}
                  </div>
                  {live?.error && (
                    <div style={{ fontSize: "var(--ui-text-11)", color: "var(--status-err)", marginTop: 2 }}>
                      {live.error}
                    </div>
                  )}
                </div>
              );
            })
          )}

          <div className="section-label" style={{ marginTop: 6 }}>
            <span>Live Log Tail (-f)</span>
          </div>
          <form
            className="git-commit-box"
            style={{ padding: "3px 4px" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (tailPath.trim()) {
                onTailLog(session, tailPath.trim());
                onClose();
              }
            }}
          >
            <input
              type="text"
              className="git-inline-input"
              value={tailPath}
              onChange={(e) => setTailPath(e.target.value)}
              placeholder="app.log or /var/log/syslog"
              aria-label="Log file path to tail"
            />
            <button
              type="submit"
              className="mini-action-btn accent"
              disabled={!tailPath.trim()}
            >
              Tail
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
