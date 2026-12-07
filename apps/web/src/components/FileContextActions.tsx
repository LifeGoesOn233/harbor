import { Copy, ExternalLink, FolderOpen, LocateFixed, Route } from "lucide-react";
import { useEffect, useState } from "react";
import { harborApi, openDesktopPath, revealDesktopPath } from "../api/client";
import { canOpenOwnedPath } from "../api/desktopPaths";
import type { SessionSummary } from "../generated";

// Use the owning filesystem's spelling, not the platform of the viewing browser.
function absoluteFilePath(root: string, relative: string): string | null {
  if (/^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\")) {
    return `${root.replace(/[\\/]+$/, "")}\\${relative.replace(/\//g, "\\")}`;
  }
  return root.startsWith("/") ? `${root.replace(/\/+$/, "")}/${relative}` : null;
}

/** Both entry points pass the clicked file and its owner, never the focused preview. */
export function FileContextActions({ session, relPath, isDirectory = false, onClose }: {
  session: SessionSummary; relPath: string; isDirectory?: boolean; onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [sshRoot, setSshRoot] = useState<{ id: string; root: string } | null>(null);
  const direct = absoluteFilePath(session.root_path, relPath);
  useEffect(() => {
    if (direct || session.node.kind !== "ssh") return;
    let active = true;
    void harborApi.listSessionFiles(session.id).then(({ resolved_root }) => {
      if (active && resolved_root) setSshRoot({ id: session.id, root: resolved_root });
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [direct, session.id, session.node.kind]);
  const absolute = direct ?? (sshRoot?.id === session.id ? absoluteFilePath(sshRoot.root, relPath) : null);
  const owned = absolute !== null && canOpenOwnedPath(session.node.kind);

  const run = async (action: () => Promise<void | string | null>) => {
    try {
      const reason = await action();
      if (reason) throw new Error(reason);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const native = (fn: (path: string) => Promise<string | null>) => run(() => {
    if (!absolute || !canOpenOwnedPath(session.node.kind)) throw new Error("Not a desktop-local file");
    return fn(absolute);
  });
  const copy = (value: string) => run(() => {
    if (!navigator.clipboard) throw new Error("Clipboard unavailable in this browser context");
    return navigator.clipboard.writeText(value);
  });

  return <>
    {owned && (isDirectory ?
      <button type="button" className="term-ctx-item" onClick={() => void native(openDesktopPath)}><FolderOpen aria-hidden="true" />Open in File Manager</button> : <>
        <button type="button" className="term-ctx-item" onClick={() => void native(revealDesktopPath)}><LocateFixed aria-hidden="true" />Show in File Manager</button>
        <button type="button" className="term-ctx-item" onClick={() => void native(openDesktopPath)}><ExternalLink aria-hidden="true" />Open with Default App</button>
      </>)}
    <button type="button" className="term-ctx-item" onClick={() => void copy(relPath)}><Copy aria-hidden="true" />Copy Relative Path</button>
    <button type="button" className="term-ctx-item" disabled={!absolute}
      onClick={() => { if (absolute) void copy(absolute); }}><Route aria-hidden="true" />Copy Absolute Path</button>
    {error && <div role="alert" className="error-banner">{error}</div>}
  </>;
}
