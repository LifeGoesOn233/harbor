import type { NodeRef } from "../generated";
import {
  canOpenLocalPath,
  canPickDirectory,
  getActiveDaemonProfile,
  getDefaultDaemonProfile,
  getDesktopLocalHubUrl,
  getDesktopRuntime,
  openDesktopPath,
  pickDesktopDirectory,
} from "./client";

type NodeKind = NodeRef["kind"] | undefined;

// A node marked "local" belongs to its Hub, not necessarily to Electron.
// A custom profile (even loopback, e.g. an SSH tunnel) or a same-origin
// development proxy is not evidence that both sides share a filesystem.
export function desktopOwnsPaths(kind: NodeKind): boolean {
  if (kind !== "local" || getDesktopRuntime() !== "electron") return false;
  const active = getActiveDaemonProfile();
  const endpoint = getDesktopLocalHubUrl();
  if (!endpoint || active.id !== getDefaultDaemonProfile().id) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.href === `${url.origin}/` && new URL(active.url).href === url.href;
  } catch {
    return false;
  }
}

export function canBrowseDirectory(kind: NodeKind): boolean {
  return desktopOwnsPaths(kind) && canPickDirectory();
}

export async function browseDirectory(kind: NodeKind, path: string): Promise<string | null> {
  if (!canBrowseDirectory(kind)) return null;
  const picked = await pickDesktopDirectory(path);
  return desktopOwnsPaths(kind) ? picked : null;
}

export function canOpenOwnedPath(kind: NodeKind): boolean {
  return desktopOwnsPaths(kind) && canOpenLocalPath();
}

export function openOwnedPath(kind: NodeKind, path: string): void {
  if (canOpenOwnedPath(kind)) void openDesktopPath(path);
}
