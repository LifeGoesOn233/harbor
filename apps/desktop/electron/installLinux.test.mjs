import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..", "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install-desktop-linux.sh");

function setupFakeRepo(baseDir, name) {
  const repoDir = path.join(baseDir, name);
  const paths = [
    "apps/desktop/node_modules/electron/dist/electron",
    "apps/web/dist/index.html",
    "target/release/harbor-daemon",
    "target/release/harbor",
  ];
  for (const rel of paths) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "#!/usr/bin/env bash\nexit 0\n");
    fs.chmodSync(full, 0o755);
  }
  const iconsDest = path.join(repoDir, "apps", "desktop", "icons");
  fs.mkdirSync(iconsDest, { recursive: true });
  for (const icon of ["32x32.png", "128x128.png", "icon.png"]) {
    fs.copyFileSync(
      path.join(REPO_ROOT, "apps", "desktop", "icons", icon),
      path.join(iconsDest, icon),
    );
  }
  const scriptsDir = path.join(repoDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  const scriptPath = path.join(scriptsDir, "install-desktop-linux.sh");
  fs.copyFileSync(INSTALL_SCRIPT, scriptPath);
  fs.chmodSync(scriptPath, 0o755);
  return { repoDir, scriptPath };
}

test("install-desktop-linux escapes spaces in HOME so GIO loads full Exec wrapper", (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux-only desktop installer test");
    return;
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-install-space-"));
  try {
    const tempHome = path.join(sandbox, "Harbor Test");
    fs.mkdirSync(tempHome, { recursive: true });
    const { scriptPath } = setupFakeRepo(sandbox, "harbor");
    execFileSync("bash", [scriptPath], {
      env: { ...process.env, HOME: tempHome, XDG_DATA_HOME: path.join(tempHome, ".local", "share") },
      stdio: "pipe",
    });

    const desktopFile = path.join(tempHome, ".local", "share", "applications", "harbor.desktop");
    const wrapperPath = path.join(tempHome, ".local", "bin", "harbor-desktop");
    const parsed = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          [
            "import json, sys, gi",
            "gi.require_version('Gio', '2.0')",
            "from gi.repository import Gio, GLib",
            "app = Gio.DesktopAppInfo.new_from_filename(sys.argv[1])",
            "assert app is not None, 'Gio could not load desktop file'",
            "ok, argv = GLib.shell_parse_argv(app.get_commandline())",
            "assert ok and len(argv) >= 1",
            "print(json.dumps({'try_exec': app.get_string('TryExec'), 'argv0': argv[0], 'cmd': app.get_commandline()}))",
          ].join("\n"),
          desktopFile,
        ],
        { encoding: "utf8" },
      ),
    );

    assert.equal(parsed.try_exec, wrapperPath);
    assert.equal(parsed.argv0, wrapperPath);
    assert.ok(parsed.cmd.includes(wrapperPath));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install-desktop-linux --uninstall only removes symlink pointing to this repo's CLI", (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux-only desktop installer test");
    return;
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-uninstall-"));
  try {
    const tempHome = path.join(sandbox, "home");
    const binDir = path.join(tempHome, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });

    const { repoDir, scriptPath } = setupFakeRepo(sandbox, "harbor");
    const { repoDir: siblingDir } = setupFakeRepo(sandbox, "harbor-project-row-preview");
    const customCli = path.join(sandbox, "custom", "harbor");
    fs.mkdirSync(path.dirname(customCli), { recursive: true });
    fs.writeFileSync(customCli, "#!/usr/bin/env bash\nexit 0\n");

    const env = { ...process.env, HOME: tempHome, XDG_DATA_HOME: path.join(tempHome, ".local", "share") };
    const cliSymlink = path.join(binDir, "harbor");

    // Case 1: symlink pointing to this repo's target/release/harbor MUST be removed.
    execFileSync("bash", [scriptPath], { env, stdio: "pipe" });
    assert.equal(fs.readlinkSync(cliSymlink), path.join(repoDir, "target", "release", "harbor"));
    execFileSync("bash", [scriptPath, "--uninstall"], { env, stdio: "pipe" });
    assert.equal(fs.existsSync(cliSymlink), false);

    // Case 2: symlink pointing to same-prefix sibling checkout MUST be preserved.
    const siblingTarget = path.join(siblingDir, "target", "release", "harbor");
    fs.symlinkSync(siblingTarget, cliSymlink);
    execFileSync("bash", [scriptPath, "--uninstall"], { env, stdio: "pipe" });
    assert.equal(fs.readlinkSync(cliSymlink), siblingTarget);

    // Case 3: user-created symlink MUST be preserved.
    fs.unlinkSync(cliSymlink);
    fs.symlinkSync(customCli, cliSymlink);
    execFileSync("bash", [scriptPath, "--uninstall"], { env, stdio: "pipe" });
    assert.equal(fs.readlinkSync(cliSymlink), customCli);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
