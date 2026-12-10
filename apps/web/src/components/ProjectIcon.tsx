import { ImagePlus, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type { Project } from "../generated";
import { useHubStore } from "../stores/hubStore";

const animals = import.meta.glob<string>("../assets/project-icons/*.png", { eager: true, import: "default" });
const colors = ["#aac4d2", "#c9b4d2", "#b3c6a5", "#d4b696", "#caaeb7", "#a6c8be"];

function tileDetails(project: Project) {
  let hash = 0;
  for (const c of project.id) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
  const letter = project.name.match(/[\p{L}\p{N}]/u)?.[0]?.toLocaleUpperCase() ?? String.fromCharCode(65 + hash % 26);
  return { letter, backgroundColor: colors[hash % colors.length] };
}

export function ProjectIcon({ project }: { project: Project }) {
  const { letter, backgroundColor } = tileDetails(project);
  const revision = project.icon_revision;
  const [failed, setFailed] = useState<string>();
  const url = revision && harborApi.projectIconUrl(project.id, revision);
  return <span className="project-icon-tile" style={{ backgroundColor }} aria-hidden="true">
    {url && failed !== url ? <img src={url} alt="" onError={() => setFailed(url)} /> : letter}
  </span>;
}

async function thumbnail(file: File) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
    throw new Error("Choose a PNG, JPEG or WebP image under 8 MB.");
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Image editing is unavailable.");
    const side = Math.min(bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 96, 96);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Unable to read this image.")), "image/png"));
  } finally { bitmap.close(); }
}

type Choice = { kind: "preset"; url: string } | { kind: "file"; blob: Blob; url: string } | { kind: "letter" };

export function ProjectIconDialog({ project, onClose, onSaved }: {
  project: Project; onClose: () => void; onSaved: (updated: Project) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [choice, setChoice] = useState<Choice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const life = useRef<AbortController | null>(null);
  const { letter, backgroundColor } = tileDetails(project);
  useEffect(() => {
    const el = dialog.current!;
    const controller = new AbortController();
    life.current = controller;
    el.showModal();
    return () => { controller.abort(); el.close(); };
  }, []);
  useEffect(() => () => { if (choice?.kind === "file") URL.revokeObjectURL(choice.url); }, [choice]);

  const chooseFile = async (file: File) => {
    const signal = life.current!.signal;
    setBusy(true); setError("");
    try {
      const blob = await thumbnail(file);
      if (!signal.aborted) setChoice({ kind: "file", blob, url: URL.createObjectURL(blob) });
    } catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  const save = async () => {
    if (!choice || busy) return;
    const signal = life.current!.signal;
    const submitEpoch = useHubStore.getState().workspaceEpoch;
    setBusy(true); setError("");
    try {
      let blob: Blob | null = null;
      if (choice.kind === "file") blob = choice.blob;
      if (choice.kind === "preset") {
        const response = await fetch(choice.url, { signal });
        if (!response.ok) throw new Error("Could not load that icon.");
        blob = await response.blob();
      }
      signal.throwIfAborted();
      const updated = await harborApi.setProjectIcon(project.id, blob, signal);
      if (!signal.aborted && submitEpoch === useHubStore.getState().workspaceEpoch) {
        onSaved(updated);
        onClose();
      }
    } catch (e) { if (!signal.aborted && submitEpoch === useHubStore.getState().workspaceEpoch) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); } }
  };
  return <dialog ref={dialog} className="modal project-icon-dialog" aria-labelledby="project-icon-heading" onCancel={onClose}>
    <div className="project-icon-heading"><h2 id="project-icon-heading">Project icon</h2><button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <div className="project-icon-preview">
      {choice ? <span className="project-icon-tile" style={{ backgroundColor }}>{choice.kind === "letter" ? letter : <img src={choice.url} alt="" />}</span> : <ProjectIcon project={project} />}
      <strong>{project.name}</strong>
    </div>
    <div className="project-icon-grid" role="group" aria-label="Animal icons">
      {Object.entries(animals).map(([path, url]) => {
        const name = path.split("/").pop()!.split(".")[0];
        return <button key={path} type="button" title={name} aria-label={name} aria-pressed={choice?.kind === "preset" && choice.url === url} disabled={busy}
          onClick={() => { setChoice({ kind: "preset", url }); setError(""); }}><img src={url} alt="" /></button>;
      })}
    </div>
    <div className="project-icon-options">
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => input.current?.click()}><ImagePlus size={15} />Choose image…</button>
      <input ref={input} type="file" hidden aria-label="Project image" accept="image/png,image/jpeg,image/webp" onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void chooseFile(file); }} />
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => { setChoice({kind:"letter"}); setError(""); }}><RotateCcw size={14} />Use initial</button>
    </div>
    {error && <div className="error-banner" role="alert">{error}</div>}
    <div className="modal-actions"><button type="button" className="btn-ghost" onClick={onClose}>Cancel</button><button type="button" className="btn-primary" disabled={!choice || busy} onClick={() => void save()}>Save</button></div>
  </dialog>;
}
