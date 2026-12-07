import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, typeInActiveTerminal, type RunningDaemon, type RunningVite,
} from "./helpers/harborEnv";

test("Claude preset sends one Done notification per Stop, not on watchdog idle", async ({ page }) => {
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
  for (const group of settings.hooks?.Stop || []) for (const hook of group.hooks) {
    execFileSync('/bin/sh', ['-c', hook.command], {input: JSON.stringify({hook_event_name: 'Stop', session_id: 'claude-id', last_assistant_message: 'private response'})});
  }
});
`, { mode: 0o755 });
    daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir,
      extraEnv: { PATH: `${fixtures.rootDir}:${process.env.PATH}` } });
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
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
    await expect(row).toHaveAttribute("data-session-state", "idle");
    expect(notifications).toEqual([]);
    for (let turn = 1; turn <= 2; turn++) {
      await typeInActiveTerminal(page, `turn ${turn}`, id);
      await expect(row).toHaveAttribute("data-session-state", "done");
      await expect.poll(() => notifications.slice()).toEqual(Array(turn).fill(id));
    }
  } finally {
    await vite?.stop();
    await daemon?.stop();
    fixtures.cleanup();
  }
});
