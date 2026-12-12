import { ExternalLink, Play, Square, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type { CommandSpec, PortForwardStatus, SessionSummary } from "../generated";
import { useHubStore } from "../stores/hubStore";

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
  const workspaceEpoch = useHubStore((s) => s.workspaceEpoch);
  const [forwards, setForwards] = useState<PortForwardStatus[]>([]);
  const [forwardBusy, setForwardBusy] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  const [tailPath, setTailPath] = useState("app.log");

  const supportsForwards = session.capabilities.forwards;
  const sshHost =
    session.node.kind === "ssh" ? session.node.ssh_host : (session.forward_ssh_host ?? "");

  const sessionIdRef = useRef(session.id);
  sessionIdRef.current = session.id;
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    setForwards([]);
    setForwardBusy(null);
    setForwardError(null);
  }, [session.id, workspaceEpoch]);

  const loadForwards = useCallback(async () => {
    abortRef.current?.abort();
    if (!supportsForwards) {
      abortRef.current = null;
      reqSeqRef.current += 1;
      setForwards([]);
      return;
    }
    const targetSessionId = session.id;
    const targetEpoch = useHubStore.getState().workspaceEpoch;
    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setForwardError(null);
    try {
      const list = await harborApi.listSessionForwards(targetSessionId, controller.signal);
      if (
        controller.signal.aborted ||
        reqSeqRef.current !== seq ||
        sessionIdRef.current !== targetSessionId ||
        useHubStore.getState().workspaceEpoch !== targetEpoch
      ) {
        return;
      }
      setForwards(list);
    } catch (err) {
      if (
        controller.signal.aborted ||
        reqSeqRef.current !== seq ||
        sessionIdRef.current !== targetSessionId ||
        useHubStore.getState().workspaceEpoch !== targetEpoch
      ) {
        return;
      }
      setForwardError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [session.id, supportsForwards]);

  useEffect(() => {
    if (open && supportsForwards) {
      void loadForwards();
    } else {
      abortRef.current?.abort();
      abortRef.current = null;
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, supportsForwards, forwardsRevision, workspaceEpoch, loadForwards]);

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
    const targetSessionId = session.id;
    const targetEpoch = workspaceEpoch;
    setForwardBusy(spec.name);
    setForwardError(null);
    try {
      if (spec.active) {
        await harborApi.stopSessionForward(targetSessionId, spec.name);
      } else {
        await harborApi.startSessionForward(targetSessionId, spec.name);
      }
      if (
        sessionIdRef.current !== targetSessionId ||
        useHubStore.getState().workspaceEpoch !== targetEpoch
      ) {
        return;
      }
      await loadForwards();
    } catch (err) {
      if (
        sessionIdRef.current !== targetSessionId ||
        useHubStore.getState().workspaceEpoch !== targetEpoch
      ) {
        return;
      }
      setForwardError(err instanceof Error ? err.message : String(err));
    } finally {
      if (
        sessionIdRef.current === targetSessionId &&
        useHubStore.getState().workspaceEpoch === targetEpoch
      ) {
        setForwardBusy(null);
      }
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
