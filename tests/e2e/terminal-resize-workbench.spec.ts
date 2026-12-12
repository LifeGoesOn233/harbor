import { expect, test } from "@playwright/test";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  readTerminalBuffer,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  waitForTerminalText,
} from "./helpers/harborEnv";

test("preserves DECRPM 2026 startup probe replies, debounces resize, and avoids tab-switch SIGWINCH", async ({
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
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-resize");

    const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
      id: string;
    }>;
    const projectId = projects[0].id;

    // Track outbound FRAME_PTY_RESIZE (0x03) frames with their exact (cols, rows) per session.
    const resizeEvents: Array<{ sessionId: string; cols: number; rows: number }> = [];
    page.on("websocket", (ws) => {
      if (new URL(ws.url()).pathname !== "/ws") return;
      ws.on("framesent", ({ payload }) => {
        if (Buffer.isBuffer(payload) && payload.length >= 21 && payload[0] === 0x03) {
          const hex = payload.subarray(1, 17).toString("hex");
          const sessionId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
          resizeEvents.push({
            sessionId,
            cols: payload.readUInt16BE(17),
            rows: payload.readUInt16BE(19),
          });
        }
      });
    });

    // Navigate first so the SPA receives `sessions_changed` immediately, then create & verify probe in scrollback BEFORE attaching.
    await gotoHarbor(page, vite.url);

    const probeScript = [
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "let acc = '';",
      "let lineBuf = '';",
      "let count = 0;",
      "process.stdin.on('data', (d) => {",
      "  const s = d.toString('latin1');",
      "  acc += s;",
      "  const re = /\\x1b\\[\\?2026;\\d+\\$y/g;",
      "  while (re.test(acc)) {",
      "    count += 1;",
      "    acc = '';",
      "    process.stdout.write(`\\r\\nDECRPM_OK_${count}\\r\\n`);",
      "  }",
      "  lineBuf += s;",
      "  if (lineBuf.includes('LIVE_PROBE')) {",
      "    lineBuf = '';",
      "    process.stdout.write('\\x1b[?2026$p');",
      "  }",
      "});",
      "process.stdout.write('PROBE_BOOT\\r\\n\\x1b[?2026$p');",
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const createRes = await request.post(`${daemon.url}/api/sessions`, {
      data: {
        project_id: projectId,
        node: { kind: "local" },
        root_path: fixtures.alphaPath,
        command: process.execPath,
        args: ["-e", probeScript],
        title: "Probe TUI",
      },
    });
    expect(createRes.status()).toBe(201);
    const probeSess = (await createRes.json()) as { id: string };

    // Confirm startup probe is ALREADY in Node/Hub scrollback BEFORE opening/attaching in browser.
    const daemonUrl = daemon.url;
    await expect
      .poll(
        async () => {
          const r = await request.get(`${daemonUrl}/api/sessions/${probeSess.id}/tail?max_bytes=8192&strip_ansi=false`);
          if (!r.ok()) return "";
          return ((await r.json()) as { content: string }).content;
        },
        { timeout: 10000 },
      )
      .toContain("\x1b[?2026$p");

    const row = page.locator(`.sidebar-session-row[data-session-id="${probeSess.id}"]`);
    await expect(row).toBeVisible();
    await row.click();
    await waitForTerminalText(page, probeSess.id, "DECRPM_OK_1", 10000);

    // Reload (re-attach): historical startup probe must be suppressed (no DECRPM_OK_2), while live probe replies.
    await page.reload();
    await expect(page.locator(`.sidebar-session-row[data-session-id="${probeSess.id}"]`)).toBeVisible();
    await page.locator(`.sidebar-session-row[data-session-id="${probeSess.id}"]`).click();
    await waitForTerminalText(page, probeSess.id, "DECRPM_OK_1", 10000);
    await page.waitForTimeout(300);
    const bufAfterReload = await readTerminalBuffer(page, probeSess.id);
    expect(bufAfterReload).not.toContain("DECRPM_OK_2");

    await page.locator(`.terminal-pane-wrap[data-session-id="${probeSess.id}"] .xterm`).click();
    await page.keyboard.type("LIVE_PROBE");
    await page.keyboard.press("Enter");
    await waitForTerminalText(page, probeSess.id, "DECRPM_OK_2", 10000);

    // Launch a second tab, switch back and forth, and verify 0 extra FRAME_PTY_RESIZE frames fire.
    await page.locator('button[aria-label^="Quick New Session"]').click();
    const shellId = await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );
    await page.waitForTimeout(250);
    const resizesBeforeSwitch = resizeEvents.length;

    await page.locator(`.tab-btn[data-session-id="${probeSess.id}"]`).click();
    await expect(page.locator(`.terminal-pane-wrap[data-session-id="${probeSess.id}"]`)).toBeVisible();
    await page.locator(`.tab-btn[data-session-id="${shellId}"]`).click();
    await expect(page.locator(`.terminal-pane-wrap[data-session-id="${shellId}"]`)).toBeVisible();
    await page.locator(`.tab-btn[data-session-id="${probeSess.id}"]`).click();
    await page.waitForTimeout(250);
    expect(resizeEvents.length).toBe(resizesBeforeSwitch);

    const lastResizeFor = (id: string) =>
      resizeEvents.filter((e) => e.sessionId === id).at(-1);
    const termSizeFor = (id: string) =>
      page.evaluate((sid) => {
        const w = window as unknown as {
          __HARBOR_TERM_SIZES__?: Map<string, () => { cols: number; rows: number }>;
        };
        return w.__HARBOR_TERM_SIZES__?.get(sid)?.() ?? null;
      }, id);

    // Drag sidebar resizer away and immediately back to original position before debounce fires:
    // stale pending timer must be canceled so final sent resize equals current xterm size.
    const resizer = page.locator(".resizer").first();
    const box = (await resizer.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 96, cy);
    await page.mouse.move(cx, cy);
    await page.mouse.up();
    await page.waitForTimeout(250);
    expect(lastResizeFor(probeSess.id)).toMatchObject((await termSizeFor(probeSess.id))!);

    // Dragging the sidebar resizer rapidly emits debounced backend resize frames matching live xterm dimensions.
    const beforeDrag = resizeEvents.length;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let step = 1; step <= 8; step++) {
      await page.mouse.move(cx + step * 12, cy);
    }
    await page.mouse.up();
    await page.waitForTimeout(300);
    const dragResizes = resizeEvents.length - beforeDrag;
    expect(dragResizes).toBeGreaterThanOrEqual(1);
    expect(dragResizes).toBeLessThanOrEqual(3);
    expect(lastResizeFor(probeSess.id)).toMatchObject((await termSizeFor(probeSess.id))!);
  } finally {
    await vite?.stop();
    await daemon?.stop();
    fixtures.cleanup();
  }
});
