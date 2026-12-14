import type { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";
import type { TerminalRendererMode } from "../utils/appearance";

export const MAX_WEBGL_CONTEXTS = 6;

interface WebglLease {
  addon: WebglAddon;
  visible: boolean;
  lastUsed: number;
}

const leases = new Map<string, WebglLease>();
const pendingTokens = new Map<string, number>();
let nextToken = 1;
let cachedHardwareSafe: boolean | null = null;

/**
 * Probes whether hardware-backed WebGL2 is healthy. On Linux hosts where Mesa DRI
 * drivers fail to load inside a GPU sandbox, Chromium may expose a broken/SwiftShader
 * WebGL context that renders blank black terminal canvases in xterm-addon-webgl.
 */
export function isHardwareWebglSafe(): boolean {
  if (cachedHardwareSafe !== null) {
    return cachedHardwareSafe;
  }
  if (typeof document === "undefined") {
    cachedHardwareSafe = false;
    return false;
  }

  try {
    const canvas = document.createElement("canvas");
    canvas.width = 4;
    canvas.height = 4;
    const gl = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    if (!gl) {
      cachedHardwareSafe = false;
      return false;
    }

    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    if (debugInfo) {
      const renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "");
      if (/swiftshader|llvmpipe|softpipe|software|mesa offscreen|disabled/i.test(renderer)) {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        cachedHardwareSafe = false;
        return false;
      }
    }

    gl.getExtension("WEBGL_lose_context")?.loseContext();
    cachedHardwareSafe = true;
    return true;
  } catch {
    cachedHardwareSafe = false;
    return false;
  }
}

function disposeLease(sessionId: string, lease: WebglLease) {
  leases.delete(sessionId);
  try {
    lease.addon.dispose();
  } catch {
    // ignore disposal errors if terminal/context is already torn down
  }
}

export function isLinuxLowDpi(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
  if (!/linux/i.test(ua)) return false;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
  return dpr < 1.5;
}

export function acquireWebgl(
  sessionId: string,
  term: Terminal,
  mode: TerminalRendererMode = "auto",
): void {
  const shouldUseWebgl =
    mode === "webgl" || (mode === "auto" && isHardwareWebglSafe() && !isLinuxLowDpi());
  if (!shouldUseWebgl) {
    releaseWebgl(sessionId);
    return;
  }

  const existing = leases.get(sessionId);
  if (existing) {
    existing.visible = true;
    existing.lastUsed = Date.now();
    return;
  }

  const requestToken = nextToken++;
  pendingTokens.set(sessionId, requestToken);

  void import("@xterm/addon-webgl")
    .then(({ WebglAddon }) => {
      if (pendingTokens.get(sessionId) !== requestToken) return;
      pendingTokens.delete(sessionId);
      if (leases.has(sessionId) || !term.element?.isConnected) return;

      while (leases.size >= MAX_WEBGL_CONTEXTS) {
        let victimId: string | null = null;
        let victimLease: WebglLease | null = null;
        for (const [id, lease] of leases.entries()) {
          if (!lease.visible && (!victimLease || lease.lastUsed < victimLease.lastUsed)) {
            victimId = id;
            victimLease = lease;
          }
        }
        if (!victimId || !victimLease) {
          return;
        }
        disposeLease(victimId, victimLease);
      }

      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        const current = leases.get(sessionId);
        if (current && current.addon === addon) {
          disposeLease(sessionId, current);
          refreshTerminalRenderer(term, true);
        } else {
          try {
            addon.dispose();
          } catch {
            // ignore
          }
        }
      });
      term.loadAddon(addon);
      leases.set(sessionId, {
        addon,
        visible: true,
        lastUsed: Date.now(),
      });
      refreshTerminalRenderer(term, true);
    })
    .catch(() => {
      if (pendingTokens.get(sessionId) === requestToken) {
        pendingTokens.delete(sessionId);
      }
      // Fallback to default DOM renderer when WebGL is unavailable
    });
}

export function markWebglHidden(sessionId: string): void {
  pendingTokens.delete(sessionId);
  const lease = leases.get(sessionId);
  if (lease) {
    lease.visible = false;
    lease.lastUsed = Date.now();
  }
}

export function refreshTerminalRenderer(term: Terminal, clearAtlas = false): void {
  if (clearAtlas) {
    try {
      term.clearTextureAtlas();
    } catch {
      // ignore if renderer/atlas is not active
    }
  }
  try {
    term.refresh(0, Math.max(0, term.rows - 1));
  } catch {
    // ignore if terminal is disposed
  }
}

export function releaseWebgl(sessionId: string): void {
  pendingTokens.delete(sessionId);
  const lease = leases.get(sessionId);
  if (lease) {
    disposeLease(sessionId, lease);
  }
}
