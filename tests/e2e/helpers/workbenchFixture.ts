import { expect, test as base, type Page } from "@playwright/test";
import {
  createTempFixtures,
  findFreePort,
  launchSessionAndWait,
  resolveBinary,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  type TempFixtures,
} from "./harborEnv";

export interface IsolatedWorkbench {
  fixtures: TempFixtures;
  daemon: RunningDaemon;
  vite: RunningVite;
  harborCliPath: string;
}

export const test = base.extend<{ wb: IsolatedWorkbench }>({
  wb: async ({}, use) => {
    const harborCliPath = resolveBinary("harbor");
    const fixtures = createTempFixtures();
    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;
    try {
      const daemonPort = await findFreePort();
      const webPort = await findFreePort();
      daemon = await startIsolatedDaemon({
        port: daemonPort,
        dataDir: fixtures.dataDir,
      });
      vite = await startIsolatedVite({
        webPort,
        daemonUrl: daemon.url,
      });
      await use({ fixtures, daemon, vite, harborCliPath });
    } finally {
      await vite?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }
  },
});

export { expect };

export async function focusProject(page: Page, projectName: string) {
  const group = page.locator(".project-group", { hasText: projectName });
  const existingRow = group.locator(".sidebar-session-row").first();
  if (await existingRow.isVisible().catch(() => false)) {
    await existingRow.click();
  } else {
    await group.locator(".project-card").click();
  }
}

export async function launchShellInFocusedProject(page: Page): Promise<string> {
  const emptyShell = page
    .locator(".agent-stage-body")
    .getByRole("button", { name: "Shell", exact: true });
  return launchSessionAndWait(page, async () => {
    if (await emptyShell.isVisible().catch(() => false)) {
      await emptyShell.click();
    } else {
      await page.locator('button[title="New Shell in current directory"]').click();
    }
  });
}

export async function togglePreviewViaPalette(page: Page) {
  await page.keyboard.press("Control+Shift+K");
  const palette = page.locator(".cmd-palette");
  await expect(palette).toBeVisible();
  await palette.locator("input.cmd-input").fill("Toggle Preview Stage");
  await palette.locator(".cmd-item", { hasText: "Toggle Preview Stage" }).click();
}
