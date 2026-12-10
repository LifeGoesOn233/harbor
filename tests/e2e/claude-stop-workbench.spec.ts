import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, typeInActiveTerminal, type RunningDaemon, type RunningVite,
} from "./helpers/harborEnv";

test("Claude preset sends one Done notification per started turn, not per duplicate Stop or watchdog idle", async ({ page }) => {
  const fixtures = createTempFixtures();
  let daemon: RunningDaemon | undefined;
  let vite: RunningVite | undefined;
  try {
    // Stand in only for Claude's turn loop. Run every configured Stop command with
    // hook stdin in the actual managed PTY environment (no model or user config).
    fs.writeFileSync(path.join(fixtures.rootDir, "claude"), `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const settings = JSON.parse(process.argv[process.argv.indexOf('--settings') + 1] || '{}');
require('node:readline').createInterface({input: process.stdin}).on('line', () => {
  for (const event of ['UserPromptSubmit', 'Stop', 'Stop']) for (const group of settings.hooks?.[event] || []) for (const hook of group.hooks) {
    execFileSync('/bin/sh', ['-c', hook.command], {input: JSON.stringify({hook_event_name: event, session_id: 'claude-id', last_assistant_message: 'private response'})});
  }
});
`, { mode: 0o755 });
    daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir,
      extraEnv: { PATH: `${fixtures.rootDir}:${process.env.PATH}` } });
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await page.addInitScript(() => {
      const calls: string[] = [];
      Object.assign(window, {
        __HARBOR_DESKTOP__: { notify: ({ sessionId }: { sessionId: string }) => calls.push(sessionId) },
        notificationCalls: calls,
      });
    });
    const desktopCalls = () => page.evaluate(() => (window as unknown as Window & { notificationCalls: string[] }).notificationCalls);
    const notifications: string[] = [];
    page.on("websocket", ws => {
      if (new URL(ws.url()).pathname !== "/ws") return;
      ws.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        const event = JSON.parse(payload);
        if (event.type === "session_notification" && event.state === "done") notifications.push(event.session_id);
      });
    });
    await gotoHarbor(page, vite.url);
    const id = await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Claude Code", exact: true }).click());
    const row = page.locator(`.sidebar-session-row[data-session-id="${id}"]`);
    await expect(row).toHaveAttribute("data-session-state", "running");
    expect(notifications).toEqual([]);
    for (let turn = 1; turn <= 2; turn++) {
      await typeInActiveTerminal(page, `turn ${turn}`, id);
      await expect(row).toHaveAttribute("data-session-state", "done");
      await expect.poll(() => notifications.slice()).toEqual(Array(turn).fill(id));
    }
    expect(await desktopCalls()).toEqual([]); // Already watching this terminal.

    const tab = page.locator(`.tab-btn[data-session-id="${id}"]`);
    await tab.locator('button[aria-label^="Close tab "]').click();
    await expect(tab).toBeHidden();
    await expect(row).toBeVisible(); // Closing the tab does not stop the process.
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);
    const sessRes = await page.request.get(`${daemon.url}/api/sessions`);
    const sessList = (await sessRes.json()) as Array<{ id: string; facts: { generation: string } }>;
    const generation = sessList.find((s) => s.id === id)!.facts.generation;
    for (const [hookState, domState] of [
      ["working", "working"],
      ["ended", "done"],
    ] as const) {
      const res = await page.request.post(`${daemon.url}/api/hooks/agent`, {
        data: { session_id: id, generation, state: hookState },
      });
      expect(res.ok()).toBe(true);
      await expect(row).toHaveAttribute("data-session-state", domState);
    }
    await expect.poll(() => notifications.slice()).toEqual([id, id, id]);
    await expect.poll(desktopCalls, { timeout: 3000 }).toEqual([id]);
  } finally {
    await vite?.stop();
    await daemon?.stop();
    fixtures.cleanup();
  }
});
