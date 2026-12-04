import { BookmarkPlus, Check, Server, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { SaveSshHostRequest, SshHostEntry } from "../generated";
import { parseSshTargetInput } from "../utils/sshTarget";

interface SshTargetPickerProps {
  inputId: string;
  label?: string;
  value: string;
  sshHosts: SshHostEntry[];
  onChange: (value: string) => void;
  onSaveHost: (req: SaveSshHostRequest) => Promise<SshHostEntry>;
}

export function SshTargetPicker({
  inputId,
  label = "SSH Host Alias or Command",
  value,
  sshHosts,
  onChange,
  onSaveHost,
}: SshTargetPickerProps) {
  const [saveOpen, setSaveOpen] = useState(false);
  const [aliasDraft, setAliasDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const parsed = useMemo(() => parseSshTargetInput(value), [value]);
  const isKnownAlias = useMemo(
    () => sshHosts.some((h) => h.host === value.trim()),
    [sshHosts, value],
  );
  const showSavePrompt = Boolean(parsed && parsed.isCommandOrDirect && !isKnownAlias);

  useEffect(() => {
    setSaveErr(null);
    setSaveMsg(null);
    if (parsed && !saveOpen) {
      setAliasDraft(parsed.suggestedAlias);
    }
  }, [value, parsed, saveOpen]);

  const filteredHosts = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q || isKnownAlias || (parsed && parsed.isCommandOrDirect)) {
      return sshHosts.slice(0, 6);
    }
    return sshHosts
      .filter(
        (h) =>
          h.host.toLowerCase().includes(q) ||
          (h.host_name && h.host_name.toLowerCase().includes(q)) ||
          (h.user && h.user.toLowerCase().includes(q)),
      )
      .slice(0, 6);
  }, [sshHosts, value, isKnownAlias, parsed]);

  const handleSave = async () => {
    if (!parsed) return;
    const alias = aliasDraft.trim();
    if (!alias) return;
    setSaving(true);
    setSaveErr(null);
    setSaveMsg(null);
    try {
      const saved = await onSaveHost({
        alias,
        host_name: parsed.host,
        user: parsed.user ?? null,
        port: parsed.port ?? null,
        identity_file: parsed.identityFile ?? null,
      });
      onChange(saved.host);
      setSaveOpen(false);
      setSaveMsg(`Saved alias "${saved.host}" to ~/.ssh/config`);
    } catch (err) {
      setSaveErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        list="harbor-ssh-hosts"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="gpu-dev or ssh -p 2222 user@host -i ~/.ssh/id_ed25519"
        required
      />

      {filteredHosts.length > 0 && (
        <div className="ssh-host-chips">
          {filteredHosts.map((h) => {
            const active = value.trim() === h.host;
            const detail = [
              h.user ? `${h.user}@` : "",
              h.host_name || "",
              h.port ? `:${h.port}` : "",
            ].join("");
            return (
              <button
                key={h.host}
                type="button"
                className={`location-chip ${active ? "active" : ""}`}
                onClick={() => onChange(h.host)}
                title={detail || h.host}
              >
                <Server size={11} />
                <span>{h.host}</span>
                {detail && <span className="preset-cmd">{detail}</span>}
              </button>
            );
          })}
        </div>
      )}

      {showSavePrompt && parsed && (
        <div className="ssh-parsed-box">
          <div className="ssh-parsed-row">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Terminal size={12} color="var(--accent)" />
              <span>
                Parsed: <code>{parsed.user ? `${parsed.user}@` : ""}{parsed.host}</code>
                {parsed.port ? `:${parsed.port}` : ""}
                {parsed.identityFile ? ` (${parsed.identityFile})` : ""}
              </span>
            </span>
            <button
              type="button"
              className="mini-link-btn"
              onClick={() => setSaveOpen((v) => !v)}
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <BookmarkPlus size={12} />
              Save to ~/.ssh/config
            </button>
          </div>
          {saveOpen && (
            <div className="git-branch-create" style={{ marginTop: 6 }}>
              <input
                type="text"
                className="git-inline-input"
                value={aliasDraft}
                onChange={(e) => setAliasDraft(e.target.value)}
                placeholder="Alias (e.g. gpu-dev)"
                aria-label="SSH config alias"
              />
              <button
                type="button"
                className="mini-action-btn accent"
                disabled={saving || !aliasDraft.trim()}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving…" : "Save Host"}
              </button>
            </div>
          )}
          {saveErr && <div className="git-inline-err" style={{ marginLeft: 0, marginTop: 5 }}>{saveErr}</div>}
        </div>
      )}

      {saveMsg && (
        <div className="git-inline-ok" style={{ marginLeft: 0, display: "inline-flex", gap: 5, alignItems: "center" }}>
          <Check size={12} />
          <span>{saveMsg}</span>
        </div>
      )}
    </div>
  );
}
