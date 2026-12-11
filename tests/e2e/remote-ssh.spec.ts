import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeNode, type FakeNodeInstance } from "./helpers/fakeNode";
import { startFakeSsh, type FakeSshInstance } from "./helpers/fakeSsh";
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
  type TempFixtures,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

let fakeSsh: FakeSshInstance;
let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;
let localForwardPort: number;

test.beforeAll(async () => {
  fakeSsh = await startFakeSsh();
  localForwardPort = await findFreePort();
  fixtures = createTempFixtures({
    remote: {
      sshHost: fakeSsh.hostAlias,
      remotePath: fakeSsh.remotePath,
      localForwardPort,
    },
  });

  const daemonPort = await findFreePort();
  const webPort = await findFreePort();
  daemon = await startIsolatedDaemon({
    port: daemonPort,
    dataDir: fixtures.dataDir,
    extraEnv: {
      HARBOR_SSH_CONFIG: fakeSsh.sshConfigPath,
      HARBOR_SSH_CONTROL_DIR: fakeSsh.controlDir,
    },
  });
  vite = await startIsolatedVite({
    webPort,
    daemonUrl: daemon.url,
  });

  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
});

test.afterAll(async () => {
  await vite?.stop();
  await daemon?.stop();
  fakeSsh?.cleanup();
  fixtures?.cleanup();
});

test.describe("Harbor Docker fake-ssh remote workbench", () => {
  test("discovers isolated SSH hosts and browses remote SFTP files, binary, and truncation", async ({
    page,
  }) => {
    const hostsRes = await fetch(`${daemon.url}/api/ssh/hosts`);
    expect(hostsRes.ok).toBe(true);
    const hosts = (await hostsRes.json()) as Array<{ host: string; port?: number }>;
    const matched = hosts.find((h) => h.host === fakeSsh.hostAlias);
    expect(matched).toBeDefined();
    expect(matched?.port).toBe(fakeSsh.mappedPort);

    await gotoHarbor(page, vite.url);

    // Launch an SSH session on Fake GPU from New Session modal
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
    await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await expect(page.locator(".statusbar .status-item")).toContainText("ssh · fake-gpu");
    await expect(page.locator(".statusbar .status-item")).toHaveAttribute(
      "title",
      "/home/harbor/workspace",
    );

    // Root SFTP entries should render
    await expect(page.locator(".tree-row", { hasText: "README.md" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "src" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "data" })).toBeVisible();

    await page.locator(".seg-tabs button", { hasText: /^TODO$/ }).click();
    await expect(page.getByText("TODO.md not found", { exact: true })).toBeVisible();
    await expect(page.locator(".error-banner")).toHaveCount(0);
    await expect(page.getByText(/checklist items .* are complete/)).toHaveCount(0);
    execFileSync("docker", ["exec", fakeSsh.containerName, "touch", `${fakeSsh.remotePath}/TODO.md`]);
    await page.getByRole("button", { name: "Reload TODO" }).click();
    await expect(page.getByText("No checklist items in TODO.md.")).toBeVisible();
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();

    // Preview remote README.md
    await page.locator(".tree-row", { hasText: "README.md" }).click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toContainText("Harbor Remote Workspace Fixture");

    // Expand src/ -> app.py
    await page.locator(".tree-row", { hasText: /^src$/ }).click();
    await expect(page.locator(".tree-row", { hasText: "app.py" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "app.py" }).click();
    await expect(preview).toContainText("harbor_remote_hello");

    // Expand data/ -> binary blob.bin + truncated large.log
    await page.locator(".tree-row", { hasText: /^data$/ }).click();
    await expect(page.locator(".tree-row", { hasText: "blob.bin" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "blob.bin" }).click();
    await expect(preview).toContainText("Binary file");

    await expect(page.locator(".tree-row", { hasText: "large.log" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "large.log" }).click();
    await expect(preview.locator(".tag-accent", { hasText: "truncated" })).toBeVisible();
    await expect(preview).toContainText("HARBOR_LARGE_LOG_LINE");

    // Wave 2 NodeCore over SSH: Quick Open, text search, inline file write, and Git diff.
    const sessionsRes = await page.request.get(`${daemon.url}/api/sessions`);
    const sessionsList = (await sessionsRes.json()) as Array<{
      id: string;
      capabilities: { git: boolean; fs_write: boolean; fs_search: boolean; forwards: boolean };
    }>;
    const sshSess = sessionsList.find((s) => s.capabilities.forwards && s.capabilities.git);
    expect(sshSess).toBeDefined();

    const quickOpenRes = await page.request.get(
      `${daemon.url}/api/sessions/${sshSess!.id}/fs/files?q=app.py`,
    );
    expect(quickOpenRes.ok()).toBe(true);
    const quickOpen = (await quickOpenRes.json()) as { files: string[] };
    expect(quickOpen.files).toContain("src/app.py");

    const searchRes = await page.request.get(
      `${daemon.url}/api/sessions/${sshSess!.id}/fs/search?q=harbor_remote_hello`,
    );
    expect(searchRes.ok()).toBe(true);
    const searchJson = (await searchRes.json()) as { matches: Array<{ rel_path: string }> };
    expect(searchJson.matches.some((m) => m.rel_path === "src/app.py")).toBe(true);

    const writeRes = await page.request.post(`${daemon.url}/api/sessions/${sshSess!.id}/fs/write`, {
      data: { path: "wave2-ssh-edit.txt", content: "ssh-node-write-ok\n" },
    });
    expect(writeRes.ok()).toBe(true);
    const persistedContent = execFileSync(
      "docker",
      ["exec", fakeSsh.containerName, "cat", `${fakeSsh.remotePath}/wave2-ssh-edit.txt`],
      { encoding: "utf8" },
    );
    expect(persistedContent).toBe("ssh-node-write-ok\n");

    // Git panel over SSH shows src/app.py unstaged diff from fake-ssh repo.
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const gitRow = page.locator(".repo-card .tree-row", { hasText: "src/app.py" }).first();
    await expect(gitRow).toBeVisible({ timeout: 10000 });
    await gitRow.click();
    await expect(preview).toContainText("harbor-ssh-git-diff");
  });

  test("SSH defaults to the login home in both dialogs and opens that directory", async ({ page }) => {
    await gotoHarbor(page, vite.url);
    await page.locator('button[title="Create Project"]').click();
    const modal = page.locator(".modal");
    await modal.locator("#project-path").fill(fixtures.alphaPath);
    await modal.getByRole("button", { name: "Remote SSH", exact: true }).click();
    await expect(modal.locator("#project-path")).toHaveValue("~/");
    await modal.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await modal.getByTitle(fixtures.alphaPath, { exact: true }).click();
    await modal.getByRole("button", { name: "SSH Host", exact: true }).click();
    const directory = modal.locator("#session-path");
    await expect(directory).toHaveValue("~/");
    await directory.fill("~/workspace");
    await modal.getByRole("button", { name: "Local", exact: true }).click();
    await modal.getByRole("button", { name: "SSH Host", exact: true }).click();
    await expect(directory).toHaveValue("~/workspace");
    await directory.fill("~/");
    await modal.locator("#session-ssh-host").fill(fakeSsh.hostAlias);
    const id = await launchSessionAndWait(page, () => modal.getByRole("button", { name: "Launch Session", exact: true }).click());
    await typeInActiveTerminal(page, 'test "$PWD" = "$HOME" && printf "LOGIN%s\\n" _HOME_OK', id);
    await waitForTerminalText(page, id, "LOGIN_HOME_OK");
    const workspace = page.locator(".tree-row", { hasText: /^workspace$/ });
    await workspace.click({ button: "right" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: vite.url });
    await page.getByRole("button", { name: "Copy Absolute Path" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fakeSsh.remotePath);
  });

  test("runs interactive SSH PTY, remote command, and end-to-end SSH port forward", async ({
    page,
  }) => {
    await gotoHarbor(page, vite.url);

    // Launch a fresh SSH PTY via New Session modal using remembered Fake GPU location
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
    const sshSessionId = await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await typeInActiveTerminal(page, "echo REMOTE_SSH_PTY_OK && pwd", sshSessionId);
    await waitForTerminalText(page, sshSessionId, "REMOTE_SSH_PTY_OK");
    await waitForTerminalText(page, sshSessionId, "/home/harbor/workspace");

    // Statusbar Forwards & Run popover displays remote commands & port forwards for the focused SSH session
    await page.locator(".statusbar button.status-btn", { hasText: /^Forwards & Run$/ }).click();

    const cmdSessionId = await launchSessionAndWait(page, () =>
      page.locator(".status-popover .repo-card", { hasText: "Remote Whoami" }).click(),
    );
    const cmdTab = page.locator(`.tab-btn[data-session-id="${cmdSessionId}"]`);
    await expect(cmdTab).toContainText("Remote Whoami");
    await waitForTerminalText(page, cmdSessionId, "harbor");
    await waitForTerminalText(page, cmdSessionId, "/home/harbor/workspace");

    // Start SSH Port Forward (127.0.0.1:localForwardPort -> container 127.0.0.1:8080)
    await page.locator(".statusbar button.status-btn", { hasText: /^Forwards & Run$/ }).click();
    const fwdCard = page.locator(".status-popover .repo-card", { hasText: "Test API" });
    await expect(fwdCard).toBeVisible();
    await fwdCard.getByRole("button", { name: "Start" }).click();
    await expect(fwdCard.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(fwdCard.locator(".dot-ok")).toBeVisible();

    // Verify real TCP traffic flows through ssh -N -L tunnel to Python HTTP server inside container
    const fwdRes = await fetch(`http://127.0.0.1:${localForwardPort}/`);
    expect(fwdRes.status).toBe(200);
    const body = (await fwdRes.json()) as { status: string; service: string; port: number };
    expect(body).toEqual({
      status: "ok",
      service: "harbor-fake-ssh-http",
      port: 8080,
    });

    // Stop Port Forward and confirm local port closes
    await fwdCard.getByRole("button", { name: "Stop" }).click();
    await expect(fwdCard.getByRole("button", { name: "Start" })).toBeVisible();
    await expect
      .poll(async () => {
        try {
          await fetch(`http://127.0.0.1:${localForwardPort}/`);
          return "open";
        } catch {
          return "closed";
        }
      })
      .toBe("closed");
  });

  test("fails fast on unreachable SSH host without fallback shell", async ({ request }) => {
    const projs = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
      id: string;
    }>;
    const res = await request.post(`${daemon.url}/api/sessions`, {
      data: {
        project_id: projs[0].id,
        node: { kind: "ssh", ssh_host: "unreachable-ssh-host-invalid" },
        root_path: "~/workspace",
        preset_id: "shell",
      },
    });
    expect(res.status()).toBe(502);
    const err = (await res.json()) as { code: string; message: string };
    expect(err.code).toBe("ssh_bootstrap_error");
    expect(err.message.toLowerCase()).toContain("ssh");
  });

  test("SSH NodeCore survives Hub restart with scrollback and auto-shuts down cleanly when idle", async ({
    page,
    request,
  }) => {
    const isoFixtures = createTempFixtures({
      remote: {
        sshHost: fakeSsh.hostAlias,
        remotePath: fakeSsh.remotePath,
        localForwardPort: await findFreePort(),
      },
    });
    const daemonPort = await findFreePort();
    const webPort = await findFreePort();
    const remoteNodeDataDir = "/home/harbor/.local/share/harbor/node-idle-test";
    const extraEnv = {
      HARBOR_SSH_CONFIG: fakeSsh.sshConfigPath,
      HARBOR_SSH_CONTROL_DIR: fakeSsh.controlDir,
      HARBOR_SSH_NODE_DATA_DIR: remoteNodeDataDir,
      HARBOR_SSH_NODE_IDLE_SECS: "3",
    };

    let isoDaemon = await startIsolatedDaemon({
      port: daemonPort,
      dataDir: isoFixtures.dataDir,
      extraEnv,
    });
    const isoVite = await startIsolatedVite({
      webPort,
      daemonUrl: isoDaemon.url,
    });

    try {
      await ensureProjectRegistered(isoDaemon.url, isoFixtures.alphaPath, "ssh-persist");
      await gotoHarbor(page, isoVite.url);
      await page.locator('button[aria-label^="Quick New Session"]').click();
      await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
      const sid = await launchSessionAndWait(page, () =>
        page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
      );

      await typeInActiveTerminal(page, "echo SSH_SURVIVES_HUB_RESTART", sid);
      await waitForTerminalText(page, sid, "SSH_SURVIVES_HUB_RESTART");

      // Remote daemon.json and auth.token must exist inside fake-ssh container.
      const filesOut = execFileSync(
        "docker",
        ["exec", fakeSsh.containerName, "ls", remoteNodeDataDir],
        { encoding: "utf8" },
      );
      expect(filesOut).toContain("daemon.json");
      expect(filesOut).toContain("auth.token");

      // Restart Hub cleanly; live SSH session and scrollback must survive.
      await isoDaemon.stop();
      isoDaemon = await startIsolatedDaemon({
        port: daemonPort,
        dataDir: isoFixtures.dataDir,
        extraEnv,
      });

      await gotoHarbor(page, isoVite.url);
      const row = page.locator(`.sidebar-session-row[data-session-id="${sid}"]`);
      await expect(row).toBeVisible({ timeout: 10000 });
      await expect(row).not.toHaveAttribute("data-session-state", "stopped");
      await row.click();
      await waitForTerminalText(page, sid, "SSH_SURVIVES_HUB_RESTART");
      await typeInActiveTerminal(page, "echo AFTER_SSH_RESTART_OK", sid);
      await waitForTerminalText(page, sid, "AFTER_SSH_RESTART_OK");

      // Delete session (live PTY -> 0) and stop Hub (Hub WS -> 0): idle watchdog exits in ~3s.
      const delRes = await request.delete(`${isoDaemon.url}/api/sessions/${sid}`);
      expect(delRes.status()).toBe(204);
      await isoDaemon.stop();

      await expect
        .poll(
          () => {
            const check = execFileSync(
              "docker",
              [
                "exec",
                fakeSsh.containerName,
                "sh",
                "-c",
                `test ! -e '${remoteNodeDataDir}/daemon.json' && test ! -e '${remoteNodeDataDir}/auth.token' && echo CLEAN || echo STILL_THERE`,
              ],
              { encoding: "utf8" },
            ).trim();
            return check;
          },
          { timeout: 12000 },
        )
        .toBe("CLEAN");
    } finally {
      await isoVite.stop();
      await isoDaemon.stop();
      isoFixtures.cleanup();
    }
  });

  test("live browser tab survives SSH control tunnel rebuild without duplicating scrollback", async ({
    page,
  }) => {
    const findTunnelPids = () => {
      const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
      const pids: number[] = [];
      for (const line of out.split("\n")) {
        if (
          line.includes(fakeSsh.sshConfigPath) &&
          line.includes(" -N ") &&
          line.includes(" -L ") &&
          line.includes("127.0.0.1:")
        ) {
          const m = line.trim().match(/^(\d+)\s+/);
          if (m) pids.push(Number(m[1]));
        }
      }
      return pids;
    };

    await gotoHarbor(page, vite.url);
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
    const sid = await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await typeInActiveTerminal(page, "printf '%s%s\\n' BEFORE_TUNNEL_ DROP_UNIQUE", sid);
    await waitForTerminalText(page, sid, "BEFORE_TUNNEL_DROP_UNIQUE");

    const oldPids = findTunnelPids();
    expect(oldPids.length).toBeGreaterThan(0);
    for (const pid of oldPids) {
      process.kill(pid, "SIGKILL");
    }

    // Supervisor detects dead control tunnel and spawns a replacement automatically.
    await expect
      .poll(
        () => findTunnelPids().filter((p) => !oldPids.includes(p)).length,
        { timeout: 15000, message: "Waiting for SSH control tunnel supervisor to rebuild tunnel" },
      )
      .toBeGreaterThan(0);

    // Type immediately once the replacement tunnel spawns (even if Hub->Node WS is still completing
    // hello + cursor resume); the Hub must preserve every prefix byte without dropping to command not found.
    await typeInActiveTerminal(page, "printf '%s%s\\n' AFTER_TUNNEL_ REBUILD_UNIQUE", sid);
    await waitForTerminalText(page, sid, "AFTER_TUNNEL_REBUILD_UNIQUE", 15000);

    const buf = await readTerminalBuffer(page, sid);
    expect(buf).not.toContain("command not found");
    const beforeMatches = buf.match(/BEFORE_TUNNEL_DROP_UNIQUE/g) ?? [];
    const afterMatches = buf.match(/AFTER_TUNNEL_REBUILD_UNIQUE/g) ?? [];
    expect(beforeMatches).toHaveLength(1);
    expect(afterMatches).toHaveLength(1);
  });

  test("HTTP remote_daemon session with decoupled forward_ssh_host flows traffic and stops cleanly", async ({
    request,
  }) => {
    const fakeNode: FakeNodeInstance = await startFakeNode();
    const isoFixtures = createTempFixtures();
    const daemonPort = await findFreePort();
    const fwdPort = await findFreePort();
    const isoDaemon = await startIsolatedDaemon({
      port: daemonPort,
      dataDir: isoFixtures.dataDir,
      extraEnv: {
        HARBOR_SSH_CONFIG: fakeSsh.sshConfigPath,
        HARBOR_SSH_CONTROL_DIR: fakeSsh.controlDir,
        HARBOR_NODE_AUTH_TOKENS: JSON.stringify({ [fakeNode.endpoint]: fakeNode.authToken }),
      },
    });

    try {
      const projRes = await request.post(`${isoDaemon.url}/api/projects`, {
        data: { name: "http-node-fwd" },
      });
      expect(projRes.status()).toBe(201);
      const proj = (await projRes.json()) as { id: string };

      const sessRes = await request.post(`${isoDaemon.url}/api/sessions`, {
        data: {
          project_id: proj.id,
          node: { kind: "remote_daemon", endpoint: fakeNode.endpoint },
          forward_ssh_host: fakeSsh.hostAlias,
          root_path: fakeNode.remotePath,
          preset_id: "shell",
          forwards: [{ name: "Fake HTTP", local_port: fwdPort, remote_port: 8080 }],
        },
      });
      expect(sessRes.status()).toBe(201);
      const session = (await sessRes.json()) as {
        id: string;
        forward_ssh_host?: string;
        capabilities: { forwards: boolean };
      };
      expect(session.forward_ssh_host).toBe(fakeSsh.hostAlias);
      expect(session.capabilities.forwards).toBe(true);

      const startFwdRes = await request.post(
        `${isoDaemon.url}/api/sessions/${session.id}/forwards/${encodeURIComponent("Fake HTTP")}/start`,
      );
      expect(startFwdRes.status()).toBe(200);
      const startedFwd = (await startFwdRes.json()) as { active: boolean; local_port: number };
      expect(startedFwd.active).toBe(true);
      expect(startedFwd.local_port).toBe(fwdPort);

      await expect
        .poll(
          async () => {
            try {
              const r = await fetch(`http://127.0.0.1:${fwdPort}/`);
              if (!r.ok) return null;
              return (await r.json()) as { status: string; service: string; port: number };
            } catch {
              return null;
            }
          },
          { timeout: 10000 },
        )
        .toEqual({ status: "ok", service: "harbor-fake-ssh-http", port: 8080 });

      // A second bare session at the same location with explicit "" forward_ssh_host keeps forwards disabled.
      const bareRes = await request.post(`${isoDaemon.url}/api/sessions`, {
        data: {
          project_id: proj.id,
          node: { kind: "remote_daemon", endpoint: fakeNode.endpoint },
          forward_ssh_host: "",
          root_path: fakeNode.remotePath,
          preset_id: "shell",
        },
      });
      expect(bareRes.status()).toBe(201);
      const bare = (await bareRes.json()) as {
        id: string;
        forward_ssh_host?: string;
        capabilities: { forwards: boolean };
      };
      expect(bare.forward_ssh_host ?? "").toBe("");
      expect(bare.capabilities.forwards).toBe(false);

      const listed = (await (
        await request.get(`${isoDaemon.url}/api/sessions?project_id=${proj.id}`)
      ).json()) as Array<{ id: string; capabilities: { forwards: boolean } }>;
      expect(listed.find((s) => s.id === bare.id)?.capabilities.forwards).toBe(false);

      const bareFwdRes = await request.get(`${isoDaemon.url}/api/sessions/${bare.id}/forwards`);
      expect(bareFwdRes.status()).toBe(501);

      // Stop tunnel and confirm port closes.
      const stopFwdRes = await request.post(
        `${isoDaemon.url}/api/sessions/${session.id}/forwards/${encodeURIComponent("Fake HTTP")}/stop`,
      );
      expect(stopFwdRes.status()).toBe(200);
      const stoppedFwd = (await stopFwdRes.json()) as { active: boolean };
      expect(stoppedFwd.active).toBe(false);

      await expect
        .poll(async () => {
          try {
            await fetch(`http://127.0.0.1:${fwdPort}/`);
            return "open";
          } catch {
            return "closed";
          }
        })
        .toBe("closed");
    } finally {
      await isoDaemon.stop();
      fakeNode.cleanup();
      isoFixtures.cleanup();
    }
  });

  test("harbor CLI --node ssh spawns on matching SSH location without --path and rejects unknown node", async ({
    request,
  }) => {
    const projects = (await (await request.get(`${daemon.url}/api/projects`)).json()) as Array<{
      id: string;
      locations: Array<{ node: { kind: string; ssh_host?: string }; root_path: string }>;
    }>;
    const proj = projects[0];
    expect(proj.locations[0].node.kind).toBe("local");

    const harborBin = path.resolve(process.cwd(), "target/debug/harbor");
    const sessionsBefore = (await (
      await request.get(`${daemon.url}/api/sessions?project_id=${proj.id}`)
    ).json()) as Array<{ id: string }>;

    // Real CLI omits --path while explicitly requesting --node ssh --host fake-gpu.
    const rawOut = execFileSync(
      harborBin,
      [
        "--daemon-url",
        daemon.url,
        "--json",
        "sessions",
        "new",
        proj.id,
        "--node",
        "ssh",
        "--host",
        fakeSsh.hostAlias,
        "--preset",
        "shell",
      ],
      { encoding: "utf8" },
    );
    const created = JSON.parse(rawOut) as {
      id: string;
      node: { kind: string; ssh_host?: string };
      root_path: string;
    };
    expect(created.node).toEqual({ kind: "ssh", ssh_host: fakeSsh.hostAlias });
    expect(created.root_path).toBe(fakeSsh.remotePath);

    // Explicit --node ssh to a host without a saved location on the project fails and creates 0 sessions.
    const countAfterCreate = (
      (await (await request.get(`${daemon.url}/api/sessions?project_id=${proj.id}`)).json()) as Array<{
        id: string;
      }>
    ).length;
    expect(countAfterCreate).toBe(sessionsBefore.length + 1);

    let failedMissing = false;
    try {
      execFileSync(
        harborBin,
        [
          "--daemon-url",
          daemon.url,
          "sessions",
          "new",
          proj.id,
          "--node",
          "ssh",
          "--host",
          "unregistered-ssh-host",
          "--preset",
          "shell",
        ],
        { encoding: "utf8", stdio: "pipe" },
      );
    } catch {
      failedMissing = true;
    }
    expect(failedMissing).toBe(true);

    const countAfterFail = (
      (await (await request.get(`${daemon.url}/api/sessions?project_id=${proj.id}`)).json()) as Array<{
        id: string;
      }>
    ).length;
    expect(countAfterFail).toBe(countAfterCreate);

    const delRes = await request.delete(`${daemon.url}/api/sessions/${created.id}`);
    expect(delRes.status()).toBe(204);
  });
});
