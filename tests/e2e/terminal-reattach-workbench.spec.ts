import net from "node:net";
import { expect, test } from "@playwright/test";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  readTerminalBuffer,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  waitForTerminalText,
} from "./helpers/harborEnv";

interface ThrottledWanProxy {
  url: string;
  resetCounter: () => void;
  getDownstreamBytes: () => number;
  stop: () => Promise<void>;
}

/**
 * In-process TCP throttling proxy adding bidirectional one-way delay (`halfRttMs`)
 * and downstream rate shaping (`bytesPerSec`) to simulate a slow Tailscale/WAN link.
 */
async function startThrottledWanProxy(
  targetPort: number,
  options: { halfRttMs: number; bytesPerSec: number },
): Promise<ThrottledWanProxy> {
  const proxyPort = await findFreePort();
  const sockets = new Set<net.Socket>();
  let downstreamWireBytes = 0;

  const server = net.createServer((clientSocket) => {
    const upstreamSocket = net.connect(targetPort, "127.0.0.1");
    sockets.add(clientSocket);
    sockets.add(upstreamSocket);

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    clientSocket.on("error", cleanup);
    upstreamSocket.on("error", cleanup);
    clientSocket.on("close", () => {
      sockets.delete(clientSocket);
      c2uTail = c2uTail.then(() => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      });
    });
    upstreamSocket.on("close", () => {
      sockets.delete(upstreamSocket);
    });

    // Upstream direction (client -> server): FIFO queue with half-RTT delay.
    let c2uTail = Promise.resolve();
    clientSocket.on("data", (chunk) => {
      clientSocket.pause();
      c2uTail = c2uTail.then(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              if (!upstreamSocket.destroyed) {
                upstreamSocket.write(chunk);
              }
              if (!clientSocket.destroyed) {
                clientSocket.resume();
              }
              resolve();
            }, options.halfRttMs);
          }),
      );
    });
    clientSocket.on("end", () => {
      c2uTail = c2uTail.then(() => {
        if (!upstreamSocket.destroyed) {
          upstreamSocket.end();
        }
      });
    });

    // Downstream direction (server -> client): half-RTT delay + byte-rate pacing.
    const maxChunk = Math.max(1024, Math.floor(options.bytesPerSec / 20)); // ~50ms slices
    let u2cTail = Promise.resolve();
    upstreamSocket.on("data", (rawChunk: Buffer | string) => {
      const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk;
      upstreamSocket.pause();
      u2cTail = u2cTail.then(async () => {
        await new Promise((r) => setTimeout(r, options.halfRttMs));
        for (let off = 0; off < chunk.length; off += maxChunk) {
          if (clientSocket.destroyed) break;
          const slice = chunk.subarray(off, Math.min(chunk.length, off + maxChunk));
          downstreamWireBytes += slice.length;
          clientSocket.write(slice);
          const paceMs = Math.max(1, Math.round((slice.length / options.bytesPerSec) * 1000));
          await new Promise((r) => setTimeout(r, paceMs));
        }
        if (!upstreamSocket.destroyed) {
          upstreamSocket.resume();
        }
      });
    });
    upstreamSocket.on("end", () => {
      u2cTail = u2cTail.then(() => {
        if (!clientSocket.destroyed) {
          clientSocket.end();
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(proxyPort, "127.0.0.1", () => resolve());
  });

  return {
    url: `http://127.0.0.1:${proxyPort}`,
    resetCounter: () => {
      downstreamWireBytes = 0;
    },
    getDownstreamBytes: () => downstreamWireBytes,
    stop: async () => {
      for (const s of sockets) {
        if (!s.destroyed) s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function attachWsTelemetry(
  page: import("@playwright/test").Page,
): {
  ptySyncs: Array<{
    session_id: string;
    kind: string;
    snapshot_bytes: number;
    snapshot_rows: number;
    total_rows: number;
    truncated_history: boolean;
    reset: boolean;
    cols: number;
    rows: number;
  }>;
  resizeFrames: Array<{ sessionId: string; cols: number; rows: number }>;
  clear: () => void;
} {
  const ptySyncs: Array<{
    session_id: string;
    kind: string;
    snapshot_bytes: number;
    snapshot_rows: number;
    total_rows: number;
    truncated_history: boolean;
    reset: boolean;
    cols: number;
    rows: number;
  }> = [];
  const resizeFrames: Array<{ sessionId: string; cols: number; rows: number }> = [];

  page.on("websocket", (ws) => {
    if (new URL(ws.url()).pathname !== "/ws") return;
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (parsed.type === "pty_sync") {
          ptySyncs.push({
            session_id: String(parsed.session_id),
            kind: String(parsed.kind),
            snapshot_bytes: Number(parsed.snapshot_bytes ?? 0),
            snapshot_rows: Number(parsed.snapshot_rows ?? 0),
            total_rows: Number(parsed.total_rows ?? 0),
            truncated_history: Boolean(parsed.truncated_history),
            reset: Boolean(parsed.reset),
            cols: Number(parsed.cols ?? 0),
            rows: Number(parsed.rows ?? 0),
          });
        }
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.on("framesent", ({ payload }) => {
      if (Buffer.isBuffer(payload) && payload.length >= 21 && payload[0] === 0x03) {
        const hex = payload.subarray(1, 17).toString("hex");
        const sessionId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        resizeFrames.push({
          sessionId,
          cols: payload.readUInt16BE(17),
          rows: payload.readUInt16BE(19),
        });
      }
    });
  });

  return {
    ptySyncs,
    resizeFrames,
    clear: () => {
      ptySyncs.length = 0;
      resizeFrames.length = 0;
    },
  };
}

test.describe("Gate 4 Shadow VT cold reattach, flow control, and WAN performance", () => {
  test("cold reattach sends compact Shadow VT snapshot with zero redundant SIGWINCH and Open Full History works", async ({
    page,
    request,
  }) => {
    const fixtures = createTempFixtures();
    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
      });
      vite = await startIsolatedVite({
        webPort: await findFreePort(),
        daemonUrl: daemon.url,
      });
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-reattach");
      const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
        id: string;
      }>;
      const projectId = projects[0].id;

      // Simulate an agy-style primary-screen TUI performing 40 clear-scrollback + synchronized redraws (>250 KiB raw).
      const redrawScript = [
        "const pad = 'X'.repeat(160);",
        "for (let r = 1; r <= 40; r++) {",
        "  let out = '\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[H';",
        "  for (let l = 0; l < 40; l++) {",
        "    out += `DELETED_FRAME_${String(r).padStart(2, '0')}_LINE_${l}_${pad}\\r\\n`;",
        "  }",
        "  out += '\\x1b[2A\\x1b[2K_INPLACE_REWRITE\\r\\n';",
        "  out += '\\x1b[?2026l';",
        "  process.stdout.write(out);",
        "}",
        "process.stdout.write('\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[HKEEP_HISTORY_LINE\\r\\nFINAL_SCREEN_MARKER\\r\\n\\x1b[?2026l');",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      const createRes = await request.post(`${daemon.url}/api/sessions`, {
        data: {
          project_id: projectId,
          node: { kind: "local" },
          root_path: fixtures.alphaPath,
          command: process.execPath,
          args: ["-e", redrawScript],
          title: "Redraw TUI",
        },
      });
      expect(createRes.status()).toBe(201);
      const sess = (await createRes.json()) as { id: string };

      const telemetry = attachWsTelemetry(page);
      await gotoHarbor(page, vite.url);

      const row = page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`);
      await expect(row).toBeVisible();
      await row.click();
      await waitForTerminalText(page, sess.id, "FINAL_SCREEN_MARKER", 15000);

      // Cold reload (new client connection, had_subscriber=true, matching viewport size).
      telemetry.clear();
      await page.reload();
      await expect(page.locator(`.daemon-pill .dot-ok`)).toBeVisible();
      await expect(page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`)).toBeVisible();
      await page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`).click();
      await waitForTerminalText(page, sess.id, "FINAL_SCREEN_MARKER", 15000);
      await page.waitForTimeout(250);

      const snapSync = telemetry.ptySyncs.find(
        (s) => s.session_id === sess.id && s.kind === "snapshot",
      );
      expect(snapSync).toBeDefined();
      expect(snapSync?.reset).toBe(true);
      expect(snapSync?.snapshot_bytes ?? 999999).toBeLessThan(32768);

      const buf = await readTerminalBuffer(page, sess.id);
      expect(buf).toContain("FINAL_SCREEN_MARKER");
      expect(buf).toContain("KEEP_HISTORY_LINE");
      expect(buf).not.toContain("DELETED_FRAME_01");

      // Zero spurious SIGWINCH when cold-reattaching at matching geometry.
      const postReloadResizes = telemetry.resizeFrames.filter((r) => r.sessionId === sess.id);
      expect(postReloadResizes).toHaveLength(0);

      // Context menu -> Open Full History opens a read-only CodeMirror preview tab.
      const xtermHost = page.locator(`.terminal-pane-wrap[data-session-id="${sess.id}"] .xterm-host`);
      await xtermHost.click({ button: "right" });
      await page.locator(".term-context-menu").getByRole("button", { name: "Open Full History" }).click();
      await expect(page.locator(`.wb-tab-preview[data-preview-tab^="history:"]`)).toBeVisible();
      const historyViewer = page.locator(".cm-content").first();
      await expect(historyViewer).toContainText("FINAL_SCREEN_MARKER", { timeout: 10000 });
      const historyText = (await historyViewer.textContent()) ?? "";
      expect(historyText).not.toContain("\u001b[");
    } finally {
      await vite?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }
  });

  test("delivers Ctrl+C promptly even under sustained high-rate PTY output flood", async ({
    page,
    request,
  }) => {
    const fixtures = createTempFixtures();
    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
      });
      vite = await startIsolatedVite({
        webPort: await findFreePort(),
        daemonUrl: daemon.url,
      });
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-flood");
      const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
        id: string;
      }>;
      const projectId = projects[0].id;

      const floodScript = [
        "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
        "const chunk = 'FLOOD_LINE_' + 'A'.repeat(120) + '\\r\\n';",
        "let flooding = true;",
        "const timer = setInterval(() => {",
        "  if (!flooding) return;",
        "  process.stdout.write(chunk.repeat(8));",
        "}, 5);",
        "process.stdin.on('data', (d) => {",
        "  if (d.includes(0x03)) {",
        "    flooding = false;",
        "    clearInterval(timer);",
        "    process.stdout.write('\\r\\nCAUGHT_SIGINT_OK\\r\\n');",
        "  }",
        "});",
      ].join(" ");

      const createRes = await request.post(`${daemon.url}/api/sessions`, {
        data: {
          project_id: projectId,
          node: { kind: "local" },
          root_path: fixtures.alphaPath,
          command: process.execPath,
          args: ["-e", floodScript],
          title: "Flood TUI",
        },
      });
      expect(createRes.status()).toBe(201);
      const sess = (await createRes.json()) as { id: string };

      await gotoHarbor(page, vite.url);
      await page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`).click();
      await waitForTerminalText(page, sess.id, "FLOOD_LINE_", 10000);

      await page.locator(`.terminal-pane-wrap[data-session-id="${sess.id}"] .xterm`).click();
      await page.keyboard.press("Control+c");
      await waitForTerminalText(page, sess.id, "CAUGHT_SIGINT_OK", 10000);
    } finally {
      await vite?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }
  });

  test("cold reattach over simulated 45 KB/s + 200ms RTT WAN link completes under 2.5s", async ({
    page,
    request,
  }) => {
    const fixtures = createTempFixtures();
    let daemon: RunningDaemon | undefined;
    let proxy: ThrottledWanProxy | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
      });
      proxy = await startThrottledWanProxy(daemon.port, {
        halfRttMs: 100, // 200ms RTT
        bytesPerSec: 45 * 1024, // 45 KB/s WAN cap
      });
      vite = await startIsolatedVite({
        webPort: await findFreePort(),
        daemonUrl: proxy.url,
      });
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-wan");
      const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
        id: string;
      }>;
      const projectId = projects[0].id;

      // >350 KiB raw ANSI output compacted by Shadow VT + permessage-deflate.
      const wanScript = [
        "const row = 'WAN_ANIM_' + 'Z'.repeat(180) + '\\r\\n';",
        "for (let i = 0; i < 45; i++) {",
        "  process.stdout.write('\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[H' + row.repeat(40) + '\\x1b[?2026l');",
        "}",
        "const lines = Array.from({ length: 24 }, (_, i) => `CLEAN_HISTORY_ROW_${i}`).join('\\r\\n');",
        "process.stdout.write('\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[H' + lines + '\\r\\nFINAL_WAN_MARKER\\r\\n\\x1b[?2026l');",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      const createRes = await request.post(`${daemon.url}/api/sessions`, {
        data: {
          project_id: projectId,
          node: { kind: "local" },
          root_path: fixtures.alphaPath,
          command: process.execPath,
          args: ["-e", wanScript],
          title: "WAN TUI",
        },
      });
      expect(createRes.status()).toBe(201);
      const sess = (await createRes.json()) as { id: string };

      await gotoHarbor(page, vite.url);
      await page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`).click();
      await waitForTerminalText(page, sess.id, "FINAL_WAN_MARKER", 15000);

      // Reload page to drop client session state, then measure cold reattach across the 45 KB/s + 200ms RTT proxy.
      await page.reload();
      await expect(page.locator(`.daemon-pill .dot-ok`)).toBeVisible();
      const row = page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`);
      await expect(row).toBeVisible();

      proxy.resetCounter();
      const t0 = Date.now();
      await row.click();
      await waitForTerminalText(page, sess.id, "FINAL_WAN_MARKER", 10000);
      const elapsedMs = Date.now() - t0;
      const wireBytesDown = proxy.getDownstreamBytes();

      console.log(
        `[WAN E2E] cold reattach elapsed=${elapsedMs}ms downstream_wire_bytes=${wireBytesDown}`,
      );
      expect(elapsedMs).toBeLessThanOrEqual(2500);
      expect(wireBytesDown).toBeLessThan(64 * 1024);
    } finally {
      await vite?.stop();
      await proxy?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }
  });

  test("top-edge history banner appears on scroll to top and expands truncated scrollback cleanly", async ({
    page,
    request,
  }) => {
    const fixtures = createTempFixtures();
    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
      });
      vite = await startIsolatedVite({
        webPort: await findFreePort(),
        daemonUrl: daemon.url,
      });
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-expand");
      const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
        id: string;
      }>;
      const projectId = projects[0].id;

      // Emit 2,200 distinct lines so cold reattach (1,000-row cap) sets truncated_history=true.
      const histScript = [
        "for (let i = 1; i <= 2200; i++) {",
        "  process.stdout.write(`HIST_LINE_${String(i).padStart(4, '0')}\\r\\n`);",
        "}",
        "process.stdout.write('HIST_END_MARKER\\r\\n');",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      const createRes = await request.post(`${daemon.url}/api/sessions`, {
        data: {
          project_id: projectId,
          node: { kind: "local" },
          root_path: fixtures.alphaPath,
          command: process.execPath,
          args: ["-e", histScript],
          title: "Expand History TUI",
        },
      });
      expect(createRes.status()).toBe(201);
      const sess = (await createRes.json()) as { id: string };

      const telemetry = attachWsTelemetry(page);
      await gotoHarbor(page, vite.url);
      await page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`).click();
      await waitForTerminalText(page, sess.id, "HIST_END_MARKER", 15000);

      // Cold reload -> only recent 1,000 rows load inline; banner stays hidden while at bottom.
      telemetry.clear();
      await page.reload();
      await expect(page.locator(".daemon-pill .dot-ok")).toBeVisible();
      await page.locator(`.sidebar-session-row[data-session-id="${sess.id}"]`).click();
      await waitForTerminalText(page, sess.id, "HIST_END_MARKER", 15000);

      const initialSnap = telemetry.ptySyncs.find(
        (s) => s.session_id === sess.id && s.kind === "snapshot",
      );
      expect(initialSnap).toBeDefined();
      expect(initialSnap?.snapshot_rows).toBe(1000);
      expect(initialSnap?.truncated_history).toBe(true);
      expect(initialSnap?.total_rows ?? 0).toBeGreaterThanOrEqual(2200);
      const bufBefore = await readTerminalBuffer(page, sess.id);
      expect(bufBefore).toContain("HIST_LINE_2200");
      expect(bufBefore).not.toContain("HIST_LINE_0100");

      const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sess.id}"]`);
      const banner = pane.locator(".term-history-banner");
      await expect(banner).toHaveCount(0);

      // Scroll to top by dragging xterm 6.0's SmoothScrollableElement vertical scrollbar slider.
      await pane.locator(".xterm").hover();
      const track = await pane.locator(".xterm-scrollable-element > .scrollbar.vertical").boundingBox();
      const slider = await pane
        .locator(".xterm-scrollable-element > .scrollbar.vertical > .slider")
        .boundingBox();
      expect(track).not.toBeNull();
      expect(slider).not.toBeNull();
      const dragX = slider!.x + slider!.width / 2;
      await page.mouse.move(dragX, slider!.y + slider!.height / 2);
      await page.mouse.down();
      await page.mouse.move(dragX, track!.y + 2, { steps: 10 });
      await page.mouse.up();

      await expect(banner).toBeVisible({ timeout: 5000 });
      await expect(banner).toContainText("1,000");
      const loadBtn = banner.getByRole("button", { name: /Load \+/ });
      await expect(loadBtn).toBeVisible();
      await expect(banner.getByRole("button", { name: "Full History" })).toBeVisible();

      // Click Load +... -> expands snapshot inline to include HIST_LINE_0100 and clears truncation once all rows load.
      telemetry.clear();
      await loadBtn.click();
      await waitForTerminalText(page, sess.id, "HIST_LINE_0100", 15000);
      await expect(banner).toHaveCount(0);
      const expandedSnap = telemetry.ptySyncs.find(
        (s) => s.session_id === sess.id && s.kind === "snapshot" && !s.truncated_history,
      );
      expect(expandedSnap).toBeDefined();
      expect(expandedSnap?.snapshot_rows ?? 0).toBeGreaterThanOrEqual(2200);
    } finally {
      await vite?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }
  });
});
