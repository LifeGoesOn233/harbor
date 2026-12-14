export interface NotificationTarget {
  hubId?: string;
  hubUrl?: string;
  projectId?: string;
  sessionId?: string;
}

export interface DesktopNotificationPayload extends Required<NotificationTarget> {
  title: string;
  body: string;
}

export interface DesktopDaemonStatus {
  ok: boolean;
  kind?: string;
  portOccupied?: boolean;
  message?: string;
  health?: import("../generated").HealthResponse;
}

interface HarborDesktopBridge {
  runtime?: string;
  platform?: string;
  remoteHub?: boolean;
  daemonUrl?: string;
  daemon?: {
    getStatus?: () => Promise<DesktopDaemonStatus | null>;
    retry?: () => Promise<DesktopDaemonStatus | null>;
    startLocal?: () => Promise<DesktopDaemonStatus | null>;
  };
  notify?: (payload: DesktopNotificationPayload) => void;
  onNotificationClick?: (
    cb: (payload: NotificationTarget) => void,
  ) => () => void;
  windowControls?: {
    minimize: () => void;
    toggleMaximize: () => void;
    close: () => void;
    isMaximized: () => Promise<boolean>;
    onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
    onResizeStateChange?: (cb: (resizing: boolean) => void) => () => void;
  };
  zoom?: {
    getFactor: () => number;
    setFactor: (factor: number) => void;
  };
  dialog?: {
    pickDirectory: (defaultPath?: string) => Promise<string | null>;
  };
  shell?: {
    showItemInFolder?: (targetPath: string) => Promise<string | null>;
    openPath: (targetPath: string) => Promise<string | null>;
  };
  files?: {
    getPathForFile: (file: File) => string;
  };
}

function getDesktopBridge(): HarborDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HARBOR_DESKTOP__?: HarborDesktopBridge }).__HARBOR_DESKTOP__;
}

export function getDesktopBridgeDaemonUrl(): string | undefined {
  return getDesktopBridge()?.daemonUrl;
}

export function getDesktopLocalHubUrl(): string | undefined {
  const bridge = getDesktopBridge();
  return bridge?.remoteHub ? undefined : bridge?.daemonUrl;
}

export async function getDesktopDaemonStatus(): Promise<DesktopDaemonStatus | null> {
  try {
    return (await getDesktopBridge()?.daemon?.getStatus?.()) ?? null;
  } catch {
    return null;
  }
}

export async function retryDesktopDaemon(): Promise<DesktopDaemonStatus | null> {
  try {
    return (await getDesktopBridge()?.daemon?.retry?.()) ?? null;
  } catch {
    return null;
  }
}

export function canStartLocalDesktopDaemon(): boolean {
  const bridge = getDesktopBridge();
  return Boolean(bridge && !bridge.remoteHub && typeof bridge.daemon?.startLocal === "function");
}

export async function startLocalDesktopDaemon(): Promise<DesktopDaemonStatus | null> {
  try {
    return (await getDesktopBridge()?.daemon?.startLocal?.()) ?? null;
  } catch {
    return null;
  }
}

export function getDesktopRuntime(): string | undefined {
  return getDesktopBridge()?.runtime;
}

export function getDesktopPlatform(): string | undefined {
  return getDesktopBridge()?.platform;
}

export function getDesktopWindowControls() {
  return getDesktopBridge()?.windowControls;
}

export function applyDesktopZoom(percent: number): boolean {
  const zoomApi = getDesktopBridge()?.zoom;
  if (!zoomApi) return false;
  zoomApi.setFactor(percent / 100);
  return true;
}

export function canPickDirectory(): boolean {
  return typeof getDesktopBridge()?.dialog?.pickDirectory === "function";
}

export async function pickDesktopDirectory(defaultPath?: string): Promise<string | null> {
  const fn = getDesktopBridge()?.dialog?.pickDirectory;
  if (!fn) return null;
  try {
    return await fn(defaultPath);
  } catch {
    return null;
  }
}

export async function revealDesktopPath(targetPath: string): Promise<string | null> {
  const reveal = getDesktopBridge()?.shell?.showItemInFolder;
  if (!reveal) return "Desktop file manager unavailable";
  return reveal(targetPath);
}

export function canOpenLocalPath(): boolean {
  return typeof getDesktopBridge()?.shell?.openPath === "function";
}

export async function openDesktopPath(targetPath: string): Promise<string | null> {
  const fn = getDesktopBridge()?.shell?.openPath;
  if (!fn) return "Desktop shell bridge unavailable";
  try {
    return await fn(targetPath);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function getDroppedFilePath(file: File): string | null {
  const fn = getDesktopBridge()?.files?.getPathForFile;
  if (typeof fn === "function") {
    try {
      const p = fn(file);
      if (p && p.trim().length > 0) return p;
    } catch {
      // fall through
    }
  }
  const legacy = (file as File & { path?: string }).path;
  return typeof legacy === "string" && legacy.trim().length > 0 ? legacy : null;
}

export function sendDesktopNotification(payload: DesktopNotificationPayload): void {
  const bridge = getDesktopBridge();
  if (bridge?.notify) {
    bridge.notify(payload);
    return;
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    const show = () => {
      const notification = new Notification(payload.title, { body: payload.body });
      notification.onclick = () => {
        window.focus();
        window.dispatchEvent(new CustomEvent("harbor:focus-session", { detail: payload }));
      };
    };
    if (Notification.permission === "granted") {
      show();
    } else if (Notification.permission === "default") {
      void Notification.requestPermission().then((perm) => {
        if (perm === "granted") {
          show();
        }
      });
    }
  }
}

export function onDesktopNotificationClick(
  cb: (payload: NotificationTarget) => void,
): () => void {
  const bridge = getDesktopBridge();
  if (bridge?.onNotificationClick) {
    return bridge.onNotificationClick(cb);
  }
  const handleClick = (event: Event) => cb((event as CustomEvent<NotificationTarget>).detail);
  window.addEventListener("harbor:focus-session", handleClick);
  return () => window.removeEventListener("harbor:focus-session", handleClick);
}
