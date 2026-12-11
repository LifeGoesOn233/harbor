import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { browseDirectory, canBrowseDirectory } from "../api/desktopPaths";
import type {
  AgentPreset,
  CommandSpec,
  CreateSessionRequest,
  NodeRef,
  Project,
  SaveSshHostRequest,
  SessionLocation,
  SessionSummary,
  SshHostEntry,
} from "../generated";
import { AgentPresetIcon } from "./icons/AgentPresetIcon";
import { SshTargetPicker } from "./SshTargetPicker";
import { useHubStore } from "../stores/hubStore";

export type SessionNodeMode = "local" | "ssh" | "remote_daemon";

interface NewSessionModalProps {
  open: boolean;
  project: Project | null;
  presets: AgentPreset[];
  sshHosts: SshHostEntry[];
  focusedSession: SessionSummary | null;
  initialNode?: NodeRef;
  initialPath?: string;
  onSaveSshHost: (payload: SaveSshHostRequest) => Promise<SshHostEntry>;
  onLaunch: (payload: CreateSessionRequest) => Promise<void>;
  onClose: () => void;
}

// Match the daemon's node::normalize_endpoint when identifying a saved location.
function endpointKey(endpoint: string) {
  const value = endpoint.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(value) ? value : `http://${value}`;
}

function sameNode(a: NodeRef, b: NodeRef): boolean {
  switch (a.kind) {
    case "local": return b.kind === "local";
    case "ssh": return b.kind === "ssh" && a.ssh_host.trim() === b.ssh_host.trim();
    case "remote_daemon": return b.kind === "remote_daemon" && endpointKey(a.endpoint) === endpointKey(b.endpoint);
  }
}

function buildNodeRef(mode: SessionNodeMode, sshHost: string, endpoint: string): NodeRef {
  if (mode === "ssh") {
    return { kind: "ssh", ssh_host: sshHost.trim() };
  }
  if (mode === "remote_daemon") {
    return { kind: "remote_daemon", endpoint: endpoint.trim() };
  }
  return { kind: "local" };
}

export function NewSessionModal({
  open,
  project,
  presets,
  sshHosts,
  focusedSession,
  initialNode,
  initialPath,
  onSaveSshHost,
  onLaunch,
  onClose,
}: NewSessionModalProps) {
  const [mode, setMode] = useState<SessionNodeMode>("local");
  const [presetId, setPresetId] = useState<string>("shell");
  const [path, setPath] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [forwardSshHost, setForwardSshHost] = useState("");
  const [title, setTitle] = useState("");
  const [commands, setCommands] = useState<CommandSpec[]>([]);
  const [forwards, setForwards] = useState<SessionLocation["forwards"]>([]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const openSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      openSeqRef.current += 1;
    }
  }, [open]);

  const directoryDrafts = useRef<Partial<Record<SessionNodeMode, string>>>({});
  const switchMode = (next: SessionNodeMode) => {
    if (next === mode) return;
    directoryDrafts.current[mode] = path;
    setPath(directoryDrafts.current[next] ?? (next === "ssh" ? "~/" : ""));
    setMode(next);
  };

  const applyLocation = useCallback((loc: SessionLocation) => {
    setPath(loc.root_path);
    setCommands(loc.commands);
    setForwards(loc.forwards);
    if (loc.node.kind === "ssh") {
      setMode("ssh");
      setSshHost(loc.node.ssh_host);
      setEndpoint("");
      setForwardSshHost("");
      setPresetId("shell");
    } else if (loc.node.kind === "remote_daemon") {
      setMode("remote_daemon");
      setEndpoint(loc.node.endpoint);
      setForwardSshHost(loc.forward_ssh_host ?? "");
      setSshHost("");
    } else {
      setMode("local");
      setSshHost("");
      setEndpoint("");
      setForwardSshHost("");
    }
  }, []);

  // Polling replaces project/session/preset objects while the user is typing.
  // Seed the draft once per opening (or when targeting a different project).
  const initializedProject = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !project) {
      initializedProject.current = null;
      return;
    }
    if (initializedProject.current === project.id) return;
    initializedProject.current = project.id;
    directoryDrafts.current = {};
    setError(null);
    setTitle("");

    const defaultPreset = presets.some((p) => p.id === "claude-code")
      ? "claude-code"
      : (presets[0]?.id ?? "shell");

    if (initialNode && initialPath) {
      const matchedLoc = project.locations.find(
        (l) => l.root_path === initialPath && sameNode(l.node, initialNode),
      );
      setCommands(matchedLoc?.commands ?? []);
      setForwards(matchedLoc?.forwards ?? []);
      setPath(initialPath);
      if (initialNode.kind === "ssh") {
        setMode("ssh");
        setSshHost(initialNode.ssh_host);
        setEndpoint("");
        setForwardSshHost("");
        setPresetId("shell");
      } else if (initialNode.kind === "remote_daemon") {
        setMode("remote_daemon");
        setEndpoint(initialNode.endpoint);
        setForwardSshHost(matchedLoc?.forward_ssh_host ?? "");
        setSshHost("");
        setPresetId(defaultPreset);
      } else {
        setMode("local");
        setSshHost("");
        setEndpoint("");
        setForwardSshHost("");
        setPresetId(defaultPreset);
      }
    } else if (focusedSession && focusedSession.project_id === project.id) {
      setPath(focusedSession.root_path);
      setCommands(focusedSession.commands);
      setForwards(focusedSession.forwards);
      if (focusedSession.node.kind === "ssh") {
        setMode("ssh");
        setSshHost(focusedSession.node.ssh_host);
        setEndpoint("");
        setForwardSshHost("");
        setPresetId("shell");
      } else if (focusedSession.node.kind === "remote_daemon") {
        setMode("remote_daemon");
        setEndpoint(focusedSession.node.endpoint);
        setForwardSshHost(focusedSession.forward_ssh_host ?? "");
        setSshHost("");
        setPresetId(defaultPreset);
      } else {
        setMode("local");
        setSshHost("");
        setEndpoint("");
        setForwardSshHost("");
        setPresetId(defaultPreset);
      }
    } else if (project.locations[0]) {
      setPresetId(project.locations[0].node.kind === "ssh" ? "shell" : defaultPreset);
      applyLocation(project.locations[0]);
    } else {
      setMode("local");
      setPath("");
      setSshHost("");
      setEndpoint("");
      setForwardSshHost("");
      setCommands([]);
      setForwards([]);
      setPresetId(defaultPreset);
    }
  }, [open, project, initialNode, initialPath, focusedSession, presets, applyLocation]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !project) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!path.trim()) return;
    const submitEpoch = useHubStore.getState().workspaceEpoch;
    const submitSeq = openSeqRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const node = buildNodeRef(mode, sshHost, endpoint);
      const fwdSsh = mode === "remote_daemon" ? forwardSshHost.trim() : "";
      await onLaunch({
        project_id: project.id,
        node,
        forward_ssh_host: fwdSsh,
        root_path: path.trim(),
        preset_id: presetId,
        command: null,
        args: null,
        cwd_rel: null,
        title: title.trim() ? title.trim() : null,
        commands,
        forwards,
        cols: 120,
        rows: 36,
      });
      if (
        mountedRef.current &&
        submitEpoch === useHubStore.getState().workspaceEpoch &&
        submitSeq === openSeqRef.current
      ) {
        onClose();
      }
    } catch (err) {
      if (
        mountedRef.current &&
        submitEpoch === useHubStore.getState().workspaceEpoch &&
        submitSeq === openSeqRef.current
      ) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (submitSeq === openSeqRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <h2>New Session in {project.name}</h2>

        {project.locations.length > 0 && (
          <div className="field">
            <label>Remembered Locations</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {project.locations.map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  className="location-chip"
                  onClick={() => applyLocation(loc)}
                  title={loc.root_path}
                >
                  <span>{loc.label}</span>
                  {(loc.node.kind === "ssh" || loc.node.kind === "remote_daemon") && (
                    <span className="tag">
                      {loc.node.kind === "ssh" ? `ssh:${loc.node.ssh_host}` : "node"}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="seg-tabs" style={{ margin: "2px 0" }}>
          <button
            type="button"
            className={`seg-tab ${mode === "local" ? "active" : ""}`}
            onClick={() => switchMode("local")}
          >
            Local
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "ssh" ? "active" : ""}`}
            onClick={() => {
              switchMode("ssh");
              setPresetId("shell");
            }}
          >
            SSH Host
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "remote_daemon" ? "active" : ""}`}
            onClick={() => switchMode("remote_daemon")}
          >
            Harbor Node
          </button>
        </div>

        <div className="field">
          <label>Agent / Shell</label>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`location-chip ${presetId === p.id ? "active" : ""}`}
                onClick={() => setPresetId(p.id)}
              >
                <AgentPresetIcon presetId={p.id} size={13} />
                {p.name}
              </button>
            ))}
          </div>
        </div>

        {mode === "ssh" && (
          <SshTargetPicker
            inputId="session-ssh-host"
            value={sshHost}
            sshHosts={sshHosts}
            onChange={setSshHost}
            onSaveHost={onSaveSshHost}
          />
        )}

        {mode === "remote_daemon" && (
          <>
            <div className="field">
              <label htmlFor="session-node-endpoint">Harbor Node Endpoint</label>
              <input
                id="session-node-endpoint"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="http://127.0.0.1:4748"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="session-forward-ssh-host">
                Forward SSH Host (optional, for port forwards)
              </label>
              <input
                id="session-forward-ssh-host"
                value={forwardSshHost}
                onChange={(e) => setForwardSshHost(e.target.value)}
                placeholder="e.g. bastion or user@host"
              />
            </div>
          </>
        )}

        <div className="field">
          <label htmlFor="session-path">Directory Path</label>
          <div className="input-with-btn">
            <input
              id="session-path"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={
                mode === "local" ? "/home/user/ws/proj" : "/workspace/remote-proj"
              }
              autoFocus
              required
            />
            {mode === "local" && canBrowseDirectory(mode) && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  void browseDirectory(mode, path).then((picked) => {
                    if (picked) setPath(picked);
                  });
                }}
              >
                Browse
              </button>
            )}
          </div>
        </div>

        <div className="field">
          <label htmlFor="session-title">Session Title (optional)</label>
          <input
            id="session-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Auto-derived from preset"
          />
        </div>

        {error && <div className="error-banner">{error}</div>}

        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={submitting || !path.trim()}
          >
            {submitting ? "Launching…" : "Launch Session"}
          </button>
        </div>
      </form>
    </div>
  );
}
