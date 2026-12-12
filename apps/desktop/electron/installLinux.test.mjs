import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function verifySha256File(shaPath, baseDir) {
  const lines = fs
    .readFileSync(shaPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(lines.length > 0, `Empty checksum file: ${shaPath}`);
  for (const line of lines) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    assert.ok(match, `Invalid checksum line: ${line}`);
    const [, expectedHex, relTarget] = match;
    const targetPath = path.resolve(baseDir, relTarget.trim());
    const actualHex = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    assert.equal(actualHex, expectedHex.toLowerCase(), `Checksum mismatch for ${relTarget}`);
  }
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..", "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install-desktop-linux.sh");
const PACKAGE_NODE_MUSL = path.join(REPO_ROOT, "scripts", "package-node-musl.sh");
const PACKAGE_RELEASE = path.join(REPO_ROOT, "scripts", "package-release.sh");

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
            "print(json.dumps({'try_exec': app.get_string('TryExec'), 'wm_class': app.get_string('StartupWMClass'), 'argv0': argv[0], 'cmd': app.get_commandline()}))",
          ].join("\n"),
          desktopFile,
        ],
        { encoding: "utf8" },
      ),
    );

    assert.equal(parsed.try_exec, wrapperPath);
    assert.equal(parsed.wm_class, "Harbor");
    assert.equal(parsed.argv0, wrapperPath);
    assert.ok(parsed.cmd.includes(wrapperPath));
    const wrapperContent = fs.readFileSync(wrapperPath, "utf8");
    assert.ok(wrapperContent.includes("--class=Harbor"));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("package-node-musl packages ssh_bootstrap-compatible binary and valid sha256", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-musl-pkg-"));
  try {
    const fakeBin = path.join(sandbox, "harbor-daemon");
    const outDir = path.join(sandbox, "out");
    fs.writeFileSync(fakeBin, "#!/usr/bin/env bash\necho harbor-daemon\n");
    fs.chmodSync(fakeBin, 0o755);

    execFileSync("bash", [PACKAGE_NODE_MUSL, "v0.2.1", "x86_64", fakeBin, outDir], {
      stdio: "pipe",
    });

    const tarPath = path.join(outDir, "harbor-node-v0.2.1-linux-x86_64-musl.tar.gz");
    const shaPath = `${tarPath}.sha256`;
    assert.equal(fs.existsSync(tarPath), true);
    assert.equal(fs.existsSync(shaPath), true);

    const listed = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" });
    assert.ok(listed.includes("harbor-node-v0.2.1-linux-x86_64-musl/harbor-daemon-linux-x86_64-musl"));
    verifySha256File(shaPath, outDir);

    // Pre-release semver tags and macOS AppleDouble suppression are also supported.
    execFileSync("bash", [PACKAGE_NODE_MUSL, "v0.3.0-rc.1", "x86_64", fakeBin, outDir], {
      stdio: "pipe",
    });
    const rcTarPath = path.join(outDir, "harbor-node-v0.3.0-rc.1-linux-x86_64-musl.tar.gz");
    assert.equal(fs.existsSync(rcTarPath), true);
    verifySha256File(`${rcTarPath}.sha256`, outDir);
    assert.ok(fs.readFileSync(PACKAGE_NODE_MUSL, "utf8").includes("COPYFILE_DISABLE=1"));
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

test("package-release bundles every local electron module imported by main.mjs and valid sha256", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-release-pkg-"));
  try {
    const repoDir = path.join(sandbox, "repo");
    const outDir = path.join(sandbox, "out");

    for (const rel of [
      "target/release/harbor",
      "target/release/harbor-daemon",
      "apps/web/dist/index.html",
      "LICENSE",
      "README.md",
      "CHANGELOG.md",
    ]) {
      const full = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `stub:${rel}\n`);
      if (rel.startsWith("target/")) fs.chmodSync(full, 0o755);
    }

    const iconsDest = path.join(repoDir, "apps", "desktop", "icons");
    fs.mkdirSync(iconsDest, { recursive: true });
    for (const icon of ["32x32.png", "128x128.png", "icon.png"]) {
      fs.copyFileSync(
        path.join(REPO_ROOT, "apps", "desktop", "icons", icon),
        path.join(iconsDest, icon),
      );
    }
    fs.copyFileSync(
      path.join(REPO_ROOT, "apps", "desktop", "package.json"),
      path.join(repoDir, "apps", "desktop", "package.json"),
    );

    const electronDest = path.join(repoDir, "apps", "desktop", "electron");
    fs.mkdirSync(electronDest, { recursive: true });
    for (const file of ["main.mjs", "preload.cjs", "daemonBootstrap.mjs", "permissions.mjs"]) {
      fs.copyFileSync(
        path.join(REPO_ROOT, "apps", "desktop", "electron", file),
        path.join(electronDest, file),
      );
    }

    const mainSrc = fs.readFileSync(path.join(electronDest, "main.mjs"), "utf8");
    const localImports = Array.from(
      mainSrc.matchAll(/from\s+["'](\.[^"']+\.(?:m?js|cjs))["']/g),
      (m) => m[1].replace(/^\.\//, ""),
    );
    assert.ok(localImports.includes("daemonBootstrap.mjs"));
    assert.ok(localImports.includes("permissions.mjs"));

    execFileSync("bash", [PACKAGE_RELEASE, "v0.2.1", "linux-x64", outDir], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const tarPath = path.join(outDir, "harbor-v0.2.1-linux-x64.tar.gz");
    const shaPath = `${tarPath}.sha256`;
    assert.equal(fs.existsSync(tarPath), true);
    assert.equal(fs.existsSync(shaPath), true);

    const listed = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" });
    for (const rel of ["main.mjs", "preload.cjs", ...localImports]) {
      assert.ok(
        listed.includes(`harbor-v0.2.1-linux-x64/apps/desktop/electron/${rel}`),
        `Expected archive to contain ${rel}`,
      );
    }
    verifySha256File(shaPath, outDir);

    // Direct execution validates 0755 bit, COPYFILE_DISABLE=1, and pre-release tag support.
    assert.notEqual(fs.statSync(PACKAGE_RELEASE).mode & 0o111, 0, "package-release.sh must be executable");
    assert.ok(fs.readFileSync(PACKAGE_RELEASE, "utf8").includes("COPYFILE_DISABLE=1"));
    execFileSync(PACKAGE_RELEASE, ["v0.3.0-rc.1", "macos-arm64", outDir], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const rcTarPath = path.join(outDir, "harbor-v0.3.0-rc.1-macos-arm64.tar.gz");
    assert.equal(fs.existsSync(rcTarPath), true);
    verifySha256File(`${rcTarPath}.sha256`, outDir);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
