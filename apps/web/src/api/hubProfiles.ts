import type { HealthResponse } from "../generated";
import { getDesktopBridgeDaemonUrl, type NotificationTarget } from "./desktopBridge";

export const SUPPORTED_PROTOCOL_VERSION = 4;

export interface DaemonProfile {
  id: string;
  name: string;
  url: string;
}

const DAEMON_PROFILES_KEY = "harbor.daemonProfiles.v1";
const ACTIVE_DAEMON_ID_KEY = "harbor.activeDaemonProfileId.v1";
const DEFAULT_DAEMON_ID = "default";

type ProfileChangeListener = (profile: DaemonProfile, switchingHub: boolean) => void;
const profileChangeListeners = new Set<ProfileChangeListener>();

export function onActiveProfileChange(cb: ProfileChangeListener): () => void {
  profileChangeListeners.add(cb);
  return () => profileChangeListeners.delete(cb);
}

/**
 * Canonical Hub storage scope key:
 * - Default Hub always uses `""` so legacy `harbor.workbenchLayouts.v3` and `harbor.sessionPreviews.v1` stay stable.
 * - Custom Hubs normalize URL form so `"http://host:4747/"` and `"http://host:4747"` map to one scope.
 */
export function hubScopeKey(profile: Pick<DaemonProfile, "id" | "url">): string {
  if (profile.id === DEFAULT_DAEMON_ID) return "";
  try {
    return `:${normalizeDaemonUrl(profile.url)}`;
  } catch {
    return `:${profile.url.trim().replace(/\/+$/, "")}`;
  }
}

export function validateHubHealth(
  health: Partial<HealthResponse> | null | undefined,
  endpointLabel?: string,
): { ok: true; health: HealthResponse } | { ok: false; message: string } {
  const target = endpointLabel || "active Hub";
  if (!health || typeof health !== "object") {
    return { ok: false, message: `Invalid /api/health payload from ${target}` };
  }
  if (health.status !== "ok") {
    return {
      ok: false,
      message: `Daemon at ${target} reported status "${String(health.status ?? "unknown")}"`,
    };
  }
  if (health.mode !== "hub") {
    return {
      ok: false,
      message: `Endpoint ${target} is running in "${String(health.mode ?? "unknown")}" mode; Workbench requires a Harbor Hub ("hub")`,
    };
  }
  if (health.protocol_version !== SUPPORTED_PROTOCOL_VERSION) {
    return {
      ok: false,
      message: `Incompatible protocol v${String(health.protocol_version ?? "?")} at ${target}; Web UI supports protocol v${SUPPORTED_PROTOCOL_VERSION}`,
    };
  }
  return { ok: true, health: health as HealthResponse };
}

function resolveDefaultDaemonBase(): string {
  const envUrl = import.meta.env.VITE_HARBOR_DAEMON_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/$/, "");
  }
  const bridgeUrl = getDesktopBridgeDaemonUrl();
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return (bridgeUrl || "http://127.0.0.1:4747").replace(/\/$/, "");
  }
  // Same-origin relative path lets Vite's /api & /ws proxy work over localhost, SSH tunnels, and remote previews
  return "";
}

export function normalizeDaemonUrl(rawUrl: string): string {
  const value = rawUrl.trim();
  const absolute = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const authority = absolute.slice(absolute.indexOf("://") + 3).split("/")[0];
    if (!authority || /[\s\\?#]/.test(value) || /@|:$/.test(authority)) throw new Error();
    const url = new URL(absolute);
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new Error("Enter a valid HTTP or HTTPS daemon URL without credentials, query, or fragment");
  }
}

function loadCustomDaemonProfiles(): DaemonProfile[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DAEMON_PROFILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DaemonProfile =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as DaemonProfile).id === "string" &&
          typeof (item as DaemonProfile).name === "string" &&
          typeof (item as DaemonProfile).url === "string" &&
          (item as DaemonProfile).id !== DEFAULT_DAEMON_ID,
      )
      .flatMap((item) => {
        try {
          return [{ id: item.id, name: item.name.trim() || item.url, url: normalizeDaemonUrl(item.url) }];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function saveCustomDaemonProfiles(profiles: DaemonProfile[]): void {
  try {
    window.localStorage.setItem(DAEMON_PROFILES_KEY, JSON.stringify(profiles));
  } catch {
    throw new Error("Could not save Hub profiles to local storage");
  }
}

export function getDefaultDaemonProfile(): DaemonProfile {
  return {
    id: DEFAULT_DAEMON_ID,
    name: "Default Hub",
    url: resolveDefaultDaemonBase(),
  };
}

export function listDaemonProfiles(): DaemonProfile[] {
  return [getDefaultDaemonProfile(), ...loadCustomDaemonProfiles()];
}

function restoreDaemonProfile(): DaemonProfile {
  const profiles = listDaemonProfiles();
  if (typeof window === "undefined") return profiles[0];
  try {
    const activeId = window.sessionStorage.getItem(ACTIVE_DAEMON_ID_KEY) ??
      window.localStorage.getItem(ACTIVE_DAEMON_ID_KEY);
    const profile = profiles.find((p) => p.id === activeId) ?? profiles[0];
    window.sessionStorage.setItem(ACTIVE_DAEMON_ID_KEY, profile.id);
    return profile;
  } catch {
    return profiles[0];
  }
}

// HTTP, WebSocket, and the UI use the same snapshot until this tab selects a hub.
let activeDaemonProfile: DaemonProfile | undefined;
let hasSwitchedHub = false;

export function getActiveDaemonProfile(): DaemonProfile {
  return activeDaemonProfile ??= restoreDaemonProfile();
}

export function getActiveDaemonBase(): string {
  return getActiveDaemonProfile().url;
}

export function addDaemonProfile(name: string, url: string): DaemonProfile {
  const normalizedUrl = normalizeDaemonUrl(url);
  const existing = loadCustomDaemonProfiles();
  const label = name.trim() || normalizedUrl.replace(/^https?:\/\//, "");
  const profile: DaemonProfile = {
    id: `daemon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: label,
    url: normalizedUrl,
  };
  saveCustomDaemonProfiles([...existing, profile]);
  return profile;
}

export function removeDaemonProfile(id: string): void {
  if (id === DEFAULT_DAEMON_ID) return;
  const wasActive = getActiveDaemonProfile().id === id;
  const remaining = loadCustomDaemonProfiles().filter((p) => p.id !== id);
  saveCustomDaemonProfiles(remaining);
  if (wasActive) setActiveDaemonProfile(DEFAULT_DAEMON_ID);
}

export function setActiveDaemonProfile(id: string): DaemonProfile {
  const profiles = listDaemonProfiles();
  const target = profiles.find((p) => p.id === id);
  if (!target) throw new Error("This Hub profile is no longer available");
  return activateProfile(target);
}

function activateProfile(target: DaemonProfile): DaemonProfile {
  const previous = getActiveDaemonProfile();
  const switchingHub = previous.id !== target.id || previous.url !== target.url;
  if (switchingHub) hasSwitchedHub = true;
  activeDaemonProfile = target;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(ACTIVE_DAEMON_ID_KEY, target.id);
      // Remember the last choice for new tabs/desktop launches, never for live routing.
      window.localStorage.setItem(ACTIVE_DAEMON_ID_KEY, target.id);
    } catch {
      // ignore
    }
  }
  for (const cb of profileChangeListeners) {
    cb(target, switchingHub);
  }
  return target;
}

export function selectNotificationHub(target: NotificationTarget): DaemonProfile | undefined {
  const current = getActiveDaemonProfile();
  // Legacy IPC has no source. Preserve default-Hub clicks only before any switch.
  if (target.hubId === undefined && target.hubUrl === undefined) {
    return !hasSwitchedHub && current.id === DEFAULT_DAEMON_ID ? current : undefined;
  }
  if (current.id === target.hubId && current.url === target.hubUrl) return current;
  const saved = listDaemonProfiles().find(p => p.id === target.hubId && p.url === target.hubUrl);
  return saved && activateProfile(saved);
}

export async function probeDaemonHealth(rawUrl: string, timeoutMs = 2500): Promise<HealthResponse> {
  const base = rawUrl.trim() ? normalizeDaemonUrl(rawUrl) : resolveDefaultDaemonBase();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/health`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = (await res.json()) as Partial<HealthResponse>;
    const checked = validateHubHealth(payload, base || window.location.origin);
    if (!checked.ok) {
      throw new Error(checked.message);
    }
    return checked.health;
  } finally {
    window.clearTimeout(timer);
  }
}
