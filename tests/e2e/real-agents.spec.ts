import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNoHorizontalOverflow,
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  readTerminalBuffer,
  repoRoot,
  startIsolatedDaemon,
  startIsolatedVite,
  waitForTerminalText,
  type RunningDaemon,
  type RunningVite,
  type TempFixtures,
} from "./helpers/harborEnv";

function commandExists(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function readZcodeKey(): string | null {
  const authPath = path.join(os.homedir(), ".config", "magpie", "plugin-auth.json");
  if (!fs.existsSync(authPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8")) as {
      zcode?: { key?: string };
    };
    const key = parsed.zcode?.key?.trim();
    return key ? key : null;
  } catch {
    return null;
  }
}

async function dismissInteractiveStartupPrompts(
  page: Page,
  sessionId: string,
  readyMatchers: RegExp[],
  timeoutMs = 30_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastEnterAt = 0;

  while (Date.now() < deadline) {
    const buf = await readTerminalBuffer(page, sessionId);
    if (readyMatchers.some((re) => re.test(buf))) {
      return buf;
    }

    const needsConfirm =
      /Yes,\s*(proceed|continue)|trust.*(folder|workspace|directory)|Custom API key|Choose the text style|Press Enter to continue|Enter to continue/i.test(
        buf,
      );
    if (needsConfirm && Date.now() - lastEnterAt > 1200) {
      await page
        .locator(`.terminal-pane-wrap[data-session-id="${sessionId}"] .xterm-host`)
        .click();
      await page.keyboard.press("Enter");
      lastEnterAt = Date.now();
    }
    await page.waitForTimeout(350);
  }

  const finalBuf = await readTerminalBuffer(page, sessionId);
  throw new Error(
    `Timed out waiting for interactive TUI prompt on session ${sessionId}. Last buffer tail:\n${finalBuf.slice(-1200)}`,
  );
}

test.describe.serial("Harbor real-agent acceptance (Claude Code + Codex CLI with GLM)", () => {
  const hasClaude = commandExists("claude");
  const hasCodex = commandExists("codex");
  const zcodeKey = readZcodeKey();

  test.skip(
    !hasClaude || !hasCodex || !zcodeKey,
    "Requires installed `claude`, `codex`, and ~/.config/magpie/plugin-auth.json zcode.key",
  );

  let fixtures: TempFixtures;
  let agentConfigRoot: string;
  let daemon: RunningDaemon;
  let vite: RunningVite;
  let page: Page;
  let claudeSessionId = "";
  let codexSessionId = "";

  const snapshotsDir = path.join(repoRoot, "artifacts", "ui-snapshots");

  test.beforeAll(async ({ browser }) => {
    fs.mkdirSync(snapshotsDir, { recursive: true });
    fixtures = createTempFixtures();

    // Put a unique codename at line 1 of README.md for Preview -> To TUI & real agent Read verification.
    const readmePath = path.join(fixtures.alphaPath, "README.md");
    const existingReadme = fs.readFileSync(readmePath, "utf8");
    fs.writeFileSync(
      readmePath,
      `HARBOR_SECRET_CODENAME=ALBATROSS-749\n${existingReadme}`,
      "utf8",
    );

    agentConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hb-real-agents-"));
    fs.chmodSync(agentConfigRoot, 0o700);

    const claudeDir = path.join(agentConfigRoot, "claude");
    const codexDir = path.join(agentConfigRoot, "codex");
    fs.mkdirSync(claudeDir, { mode: 0o700, recursive: true });
    fs.mkdirSync(codexDir, { mode: 0o700, recursive: true });

    const claudeSettings = {
      model: "GLM-5.3-Flash",
      theme: "dark",
      skipDangerousModePermissionPrompt: true,
      permissions: {
        allow: ["Read"],
      },
      env: {
        ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: zcodeKey,
        ANTHROPIC_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "GLM-5.3",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    };
    const claudeSettingsPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings, null, 2), { mode: 0o600 });

    const claudeState = {
      numStartups: 1,
      theme: "dark",
      hasCompletedOnboarding: true,
      lastOnboardingVersion: "2.1.334",
      projects: {
        [fixtures.alphaPath]: {
          hasTrustDialogAccepted: true,
          allowedTools: ["Read"],
        },
      },
    };
    fs.writeFileSync(path.join(claudeDir, ".claude.json"), JSON.stringify(claudeState, null, 2), {
      mode: 0o600,
    });

    const userCodexAuth = path.join(os.homedir(), ".codex", "auth.json");
    if (fs.existsSync(userCodexAuth)) {
      fs.copyFileSync(userCodexAuth, path.join(codexDir, "auth.json"));
      fs.chmodSync(path.join(codexDir, "auth.json"), 0o600);
    }
    const codexCatalog = path.join(os.homedir(), ".codex", "magpie-desktop-models.json");
    const catalogLine = fs.existsSync(codexCatalog)
      ? `model_catalog_json = ${JSON.stringify(codexCatalog)}\n`
      : "";
    const codexConfig = [
      'cli_auth_credentials_store = "file"',
      'model = "auto/glm-5.3-flash"',
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      catalogLine.trimEnd(),
      'sandbox_mode = "danger-full-access"',
      'approval_policy = "never"',
      "",
      `[projects.${JSON.stringify(fixtures.alphaPath)}]`,
      'trust_level = "trusted"',
      "",
    ]
      .filter(Boolean)
      .join("\n");
    fs.writeFileSync(path.join(codexDir, "config.toml"), codexConfig, { mode: 0o600 });

    const daemonPort = await findFreePort();
    const webPort = await findFreePort();
    daemon = await startIsolatedDaemon({
      port: daemonPort,
      dataDir: fixtures.dataDir,
      extraEnv: {
        CLAUDE_CONFIG_DIR: claudeDir,
        CODEX_HOME: codexDir,
        ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: zcodeKey!,
        ANTHROPIC_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "GLM-5.3-Flash",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "GLM-5.3",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    });
    vite = await startIsolatedVite({
      webPort,
      daemonUrl: daemon.url,
    });

    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "real-accept");

    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await gotoHarbor(page, vite.url);
    await expect(page.locator(".project-card", { hasText: "real-accept" })).toHaveClass(
      /selected/,
      { timeout: 10_000 },
    );
  });

  test.afterAll(async () => {
    await page?.close().catch(() => {});
    await vite?.stop().catch(() => {});
    await daemon?.stop().catch(() => {});
    if (agentConfigRoot) {
      // Codex spawns a detached app-server daemon inside CODEX_HOME; clean up only this test's copy.
      try {
        execFileSync("pkill", ["-f", agentConfigRoot], { stdio: "ignore" });
      } catch {
        // No detached helper running.
      }
      fs.rmSync(agentConfigRoot, { recursive: true, force: true });
    }
    fixtures?.cleanup();
  });

  test("1. Real Claude Code TUI drives GLM via BigModel key & supports Preview -> To TUI", async () => {
    claudeSessionId = await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Claude Code", exact: true }).click(),
    );

    await dismissInteractiveStartupPrompts(
      page,
      claudeSessionId,
      [/Claude Code|GLM-5\.3|Try "|❯|>/i],
      45_000,
    );

    // Test Harbor Preview -> To TUI bracketed paste into the live Claude Code TUI
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toContainText("HARBOR_SECRET_CODENAME=ALBATROSS-749");
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await preview.locator("button.code-ln", { hasText: /^1$/ }).click();
    await preview.getByRole("button", { name: "To TUI" }).click();

    await waitForTerminalText(page, claudeSessionId, "README.md", 10_000);

    const claudePane = page.locator(`.terminal-pane-wrap[data-session-id="${claudeSessionId}"]`);
    await claudePane.locator(".xterm-host").click();
    await page.keyboard.type(
      "Read this file carefully and reply with the exact HARBOR_SECRET_CODENAME value and the token CLAUDE_HARBOR_OK.",
      { delay: 8 },
    );
    await page.waitForTimeout(200);
    await page.keyboard.press("Enter");

    await waitForTerminalText(page, claudeSessionId, "ALBATROSS-749", 90_000);
    await waitForTerminalText(page, claudeSessionId, "CLAUDE_HARBOR_OK", 30_000);

    const claudeTab = page.locator(`.tab-btn[data-session-id="${claudeSessionId}"]`);
    const claudeState = await claudeTab.getAttribute("data-session-state");
    expect(claudeState).not.toBe("exited");

    await page.screenshot({
      path: path.join(snapshotsDir, "real-01-claude-code-glm.png"),
      fullPage: false,
    });
  });

  test("2. Real Codex CLI TUI drives GLM via Magpie gateway inside Harbor PTY", async () => {
    await page.locator('button[title="New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Codex CLI" }).click();
    codexSessionId = await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await dismissInteractiveStartupPrompts(
      page,
      codexSessionId,
      [/OpenAI Codex|auto\/glm-5\.3|›|context left/i],
      45_000,
    );

    const codexPane = page.locator(`.terminal-pane-wrap[data-session-id="${codexSessionId}"]`);
    await codexPane.locator(".xterm-host").click();
    await page.keyboard.type(
      "Read README.md in the current directory and reply with its HARBOR_SECRET_CODENAME value plus the exact token CODEX_HARBOR_OK.",
      { delay: 8 },
    );
    await page.waitForTimeout(200);
    await page.keyboard.press("Enter");

    await waitForTerminalText(page, codexSessionId, "ALBATROSS-749", 90_000);
    await waitForTerminalText(page, codexSessionId, "CODEX_HARBOR_OK", 30_000);

    const codexTab = page.locator(`.tab-btn[data-session-id="${codexSessionId}"]`);
    const codexState = await codexTab.getAttribute("data-session-state");
    expect(codexState).not.toBe("exited");

    await page.screenshot({
      path: path.join(snapshotsDir, "real-02-codex-cli-glm.png"),
      fullPage: false,
    });
  });

  test("3. Side-by-side Split View renders live Claude Code & Codex CLI cleanly", async () => {
    await page
      .locator('button[title="Toggle Split TUI View (2 agents side by side)"]')
      .click();

    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${claudeSessionId}"]`),
    ).toBeVisible();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${codexSessionId}"]`),
    ).toBeVisible();

    await page.waitForTimeout(400);
    await assertNoHorizontalOverflow(page);

    await page.screenshot({
      path: path.join(snapshotsDir, "real-03-claude-codex-split.png"),
      fullPage: false,
    });
  });
});
