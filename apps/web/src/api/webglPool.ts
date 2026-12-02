import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";

export const MAX_WEBGL_CONTEXTS = 6;

interface WebglLease {
  addon: WebglAddon;
  visible: boolean;
  lastUsed: number;
}

const leases = new Map<string, WebglLease>();

function disposeLease(sessionId: string, lease: WebglLease) {
  leases.delete(sessionId);
  try {
    lease.addon.dispose();
  } catch {
    // ignore disposal errors if terminal/context is already torn down
  }
}

export function acquireWebgl(sessionId: string, term: Terminal): void {
  const existing = leases.get(sessionId);
  if (existing) {
    existing.visible = true;
    existing.lastUsed = Date.now();
    return;
  }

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
      // All leased contexts are currently visible; let this pane use the DOM renderer
      return;
    }
    disposeLease(victimId, victimLease);
  }

  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      const current = leases.get(sessionId);
      if (current && current.addon === addon) {
        disposeLease(sessionId, current);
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
  } catch {
    // Fallback to default DOM renderer when WebGL is unavailable
  }
}

export function markWebglHidden(sessionId: string): void {
  const lease = leases.get(sessionId);
  if (lease) {
    lease.visible = false;
    lease.lastUsed = Date.now();
  }
}

export function releaseWebgl(sessionId: string): void {
  const lease = leases.get(sessionId);
  if (lease) {
    disposeLease(sessionId, lease);
  }
}
