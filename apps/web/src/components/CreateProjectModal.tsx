import { useEffect, useRef, useState, type FormEvent } from "react";
import { harborApi } from "../api/client";
import { browseDirectory, canBrowseDirectory } from "../api/desktopPaths";
import type { NodeRef, Project, SaveSshHostRequest, SshHostEntry } from "../generated";
import { useHubStore } from "../stores/hubStore";
import { SshTargetPicker } from "./SshTargetPicker";

export type ProjectInitMode = "empty" | "local" | "ssh" | "remote_daemon";

interface CreateProjectModalProps {
  open: boolean;
  sshHosts: SshHostEntry[];
  onSaveSshHost: (payload: SaveSshHostRequest) => Promise<SshHostEntry>;
  onCreated: (project: Project) => Promise<void> | void;
  onClose: () => void;
}

function buildProjectNodeRef(
  mode: ProjectInitMode,
  sshHost: string,
  endpoint: string,
): NodeRef | null {
  if (mode === "ssh") {
    return { kind: "ssh", ssh_host: sshHost.trim() };
  }
  if (mode === "remote_daemon") {
    return { kind: "remote_daemon", endpoint: endpoint.trim() };
  }
  if (mode === "local") {
    return { kind: "local" };
  }
  return null;
}

export function CreateProjectModal({
  open,
  sshHosts,
  onSaveSshHost,
  onCreated,
  onClose,
}: CreateProjectModalProps) {
  const [mode, setMode] = useState<ProjectInitMode>("local");
  const [name, setName] = useState("");
  const [paths, setPaths] = useState<Partial<Record<ProjectInitMode, string>>>({});
  const path = paths[mode] ?? (mode === "ssh" ? "~/" : "");
  const setPath = (value: string) => setPaths(prev => ({ ...prev, [mode]: value }));
  const [sshHost, setSshHost] = useState("");
  const [nodeEndpoint, setNodeEndpoint] = useState("");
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

  useEffect(() => {
    if (!open) return;
    setError(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode !== "empty" && !path.trim()) return;
    if (mode === "empty" && !name.trim()) return;
    const submitEpoch = useHubStore.getState().workspaceEpoch;
    const submitSeq = openSeqRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const payload =
        mode === "empty"
          ? { name: name.trim(), root_path: null, node: null }
          : {
              name: name.trim() ? name.trim() : null,
              root_path: path.trim(),
              node: buildProjectNodeRef(mode, sshHost, nodeEndpoint),
            };
      const created = await harborApi.registerProject(payload);
      if (submitEpoch !== useHubStore.getState().workspaceEpoch) return;
      setPaths({});
      setName("");
      setSshHost("");
      setNodeEndpoint("");
      setMode("local");
      await onCreated(created);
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
        <h2>Create Project</h2>
        <div className="seg-tabs" style={{ margin: "2px 0" }}>
          <button
            type="button"
            className={`seg-tab ${mode === "local" ? "active" : ""}`}
            onClick={() => setMode("local")}
          >
            Local Folder
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "ssh" ? "active" : ""}`}
            onClick={() => setMode("ssh")}
          >
            Remote SSH
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "remote_daemon" ? "active" : ""}`}
            onClick={() => setMode("remote_daemon")}
          >
            Harbor Node
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "empty" ? "active" : ""}`}
            onClick={() => setMode("empty")}
          >
            Empty
          </button>
        </div>

        {mode === "ssh" && (
          <SshTargetPicker
            inputId="project-ssh-host"
            value={sshHost}
            sshHosts={sshHosts}
            onChange={setSshHost}
            onSaveHost={onSaveSshHost}
          />
        )}

        {mode === "remote_daemon" && (
          <div className="field">
            <label htmlFor="project-node-endpoint">Harbor Node Endpoint</label>
            <input
              id="project-node-endpoint"
              value={nodeEndpoint}
              onChange={(e) => setNodeEndpoint(e.target.value)}
              placeholder="http://127.0.0.1:4748"
              required
            />
          </div>
        )}

        {mode !== "empty" && (
          <div className="field">
            <label htmlFor="project-path">
              {mode === "local" ? "Initial Directory Path" : "Remote Directory Path"}
            </label>
            <div className="input-with-btn">
              <input
                id="project-path"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder={
                  mode === "local" ? "/home/user/ws/my-project" : "/workspace/remote-proj"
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
        )}

        <div className="field">
          <label htmlFor="project-name">
            Project Name{mode === "empty" ? "" : " (optional)"}
          </label>
          <input
            id="project-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              mode === "empty" ? "My Cross-Machine Project" : "Auto-derived from folder"
            }
            autoFocus={mode === "empty"}
            required={mode === "empty"}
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
            disabled={submitting || (mode === "empty" ? !name.trim() : !path.trim())}
          >
            {submitting ? "Creating…" : "Create Project"}
          </button>
        </div>
      </form>
    </div>
  );
}
