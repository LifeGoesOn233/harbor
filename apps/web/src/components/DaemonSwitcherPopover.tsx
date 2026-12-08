import { Check, Plus, RefreshCw, Server, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  addDaemonProfile,
  listDaemonProfiles,
  probeDaemonHealth,
  removeDaemonProfile,
  setActiveDaemonProfile,
  type DaemonProfile,
} from "../api/client";
import type { HealthResponse } from "../generated";

interface DaemonSwitcherPopoverProps {
  open: boolean;
  activeProfile: DaemonProfile;
  health: HealthResponse | null;
  errorMessage?: string | null;
  wsConnected: boolean;
  onSelectProfile: (profile: DaemonProfile) => void;
  onReconnect: () => void;
  onClose: () => void;
}

export function DaemonSwitcherPopover({
  open,
  activeProfile,
  health,
  errorMessage,
  wsConnected,
  onSelectProfile,
  onReconnect,
  onClose,
}: DaemonSwitcherPopoverProps) {
  const [profiles, setProfiles] = useState<DaemonProfile[]>(() => listDaemonProfiles());
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const probeRequest = useRef(0);
  const [probeState, setProbeState] = useState<{
    kind: "idle" | "probing" | "ok" | "err";
    text?: string;
  }>({ kind: "idle" });

  useEffect(() => {
    if (!open) return;
    setProfiles(listDaemonProfiles());
    setProbeState({ kind: "idle" });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      probeRequest.current++;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const displayUrl =
    activeProfile.url || (typeof window !== "undefined" ? window.location.origin : "same-origin");

  const handleProbe = async () => {
    const request = ++probeRequest.current;
    if (!newUrl.trim()) {
      setProbeState({ kind: "err", text: "Enter a daemon URL first (e.g. http://127.0.0.1:4747)" });
      return;
    }
    setProbeState({ kind: "probing", text: "Checking /api/health..." });
    try {
      const started = performance.now();
      const res = await probeDaemonHealth(newUrl);
      if (request !== probeRequest.current) return;
      const ms = Math.round(performance.now() - started);
      setProbeState({
        kind: "ok",
        text: `Reachable (${ms}ms) · v${res.version} · mode=${res.mode}`,
      });
    } catch (err) {
      if (request !== probeRequest.current) return;
      setProbeState({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleAddAndConnect = (e: React.FormEvent) => {
    e.preventDefault();
    probeRequest.current++;
    try {
      const created = addDaemonProfile(newName, newUrl);
      const selected = setActiveDaemonProfile(created.id);
      setProfiles(listDaemonProfiles());
      setNewName("");
      setNewUrl("");
      setProbeState({ kind: "idle" });
      onSelectProfile(selected);
      onClose();
    } catch (err) {
      setProbeState({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleChoose = (profile: DaemonProfile) => {
    try {
      onSelectProfile(setActiveDaemonProfile(profile.id));
      onClose();
    } catch (err) {
      setProbeState({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDelete = (id: string) => {
    try {
      removeDaemonProfile(id);
      const remaining = listDaemonProfiles();
      setProfiles(remaining);
      if (id === activeProfile.id) onSelectProfile(remaining[0]);
    } catch (err) {
      setProbeState({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div
      className="status-popover status-popover-left"
      role="dialog"
      aria-label="Daemon Connection Switcher"
      data-testid="daemon-switcher-popover"
    >
      <div className="status-popover-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
          <Server size={12} color="var(--accent)" />
          Daemon Connection
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className="icon-btn"
            onClick={onReconnect}
            title="Reconnect WebSocket & Refresh"
            aria-label="Reconnect"
          >
            <RefreshCw size={12} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={12} />
          </button>
        </div>
      </div>

      <div className="daemon-summary-card">
        <div className="daemon-summary-row">
          <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
          <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
            {activeProfile.name}
          </span>
          {health ? (
            <span className="status-popover-badge ok">
              v{health.version} · PID {health.pid}
            </span>
          ) : (
            <span className="status-popover-badge err">Offline</span>
          )}
        </div>
        <div className="daemon-summary-url">{displayUrl}</div>
        {errorMessage && !health && (
          <div className="status-popover-hint err">{errorMessage}</div>
        )}
      </div>

      <div className="status-popover-section">
        <div className="status-popover-label">Saved Endpoints</div>
        <div className="daemon-profile-list">
          {profiles.map((p) => {
            const isActive = p.id === activeProfile.id;
            return (
              <div key={p.id} className={`daemon-profile-row ${isActive ? "active" : ""}`}>
                <button
                  type="button"
                  className="daemon-profile-pick"
                  onClick={() => handleChoose(p)}
                >
                  <span className="daemon-profile-name">
                    {isActive && <Check size={11} color="var(--accent)" />}
                    {p.name}
                  </span>
                  <span className="daemon-profile-url">
                    {p.url || "Same-origin proxy (/api)"}
                  </span>
                </button>
                {p.id !== "default" && (
                  <button
                    type="button"
                    className="icon-btn danger"
                    onClick={() => handleDelete(p.id)}
                    title="Remove endpoint"
                    aria-label={`Remove ${p.name}`}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <form className="status-popover-section" onSubmit={handleAddAndConnect}>
        <div className="status-popover-label">Connect Custom Daemon</div>
        <input
          className="status-popover-input"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="Label (e.g. Lab GPU Hub)"
        />
        <div style={{ display: "flex", gap: 6 }}>
          <input
            className="status-popover-input"
            style={{ flex: 1 }}
            value={newUrl}
            onChange={(e) => {
              probeRequest.current++;
              setNewUrl(e.target.value);
              setProbeState({ kind: "idle" });
            }}
            placeholder="http://10.0.0.5:4747"
          />
          <button
            type="button"
            className="mini-btn"
            onClick={() => void handleProbe()}
            disabled={probeState.kind === "probing"}
          >
            Test
          </button>
        </div>
        {probeState.kind !== "idle" && probeState.text && (
          <div
            className={`status-popover-hint ${
              probeState.kind === "ok"
                ? "ok"
                : probeState.kind === "err"
                  ? "err"
                  : ""
            }`}
          >
            {probeState.text}
          </div>
        )}
        <button type="submit" className="mini-btn primary" disabled={!newUrl.trim()}>
          <Plus size={11} />
          Add & Switch
        </button>
      </form>
    </div>
  );
}
