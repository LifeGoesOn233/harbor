// Smoke-test trusted artifacts produced by package-release.sh, without using the checkout's daemon or web assets.
const { _electron } = require('@playwright/test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

async function main() {
  const [archive, version] = process.argv.slice(2);
  const name = path.basename(archive, '.tar.gz');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-release-smoke-'));
  const root = path.join(tmp, name);
  const portServer = net.createServer();
  let app, daemonPid;
  try {
    execFileSync('tar', ['-xzf', path.resolve(archive), '-C', tmp]);
    await new Promise((resolve, reject) => portServer.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));
    const data = path.join(tmp, 'data');
    const env = { ...process.env, HARBOR_HOST: '127.0.0.1', HARBOR_PORT: String(port), HARBOR_DATA_DIR: data,
      HARBOR_USER_DATA_DIR: path.join(tmp, 'profile'), HARBOR_ALLOW_MULTI_INSTANCE: '1', DBUS_SESSION_BUS_ADDRESS: 'disabled:' };
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'HARBOR_DEV_URL']) delete env[key];
    app = await _electron.launch({ executablePath: require(require.resolve('electron', { paths: [path.resolve(__dirname, '../apps/desktop')] })),
      args: [path.join(root, 'apps/desktop/electron/main.mjs'), '--no-sandbox', '--ozone-platform=headless'], cwd: root, env });
    const page = await app.firstWindow();
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.data_dir, data);
    daemonPid = health.pid;
    assert.equal(health.version, version);
    assert.equal(fs.realpathSync(`/proc/${daemonPid}/exe`), path.join(root, 'harbor-daemon'));
    await page.getByTestId('daemon-pill-btn').filter({ hasText: `v${version}` }).waitFor();
    assert.equal(page.url(), pathToFileURL(path.join(root, 'apps/web/dist/index.html')).href);

  } finally {
    if (daemonPid) { try { process.kill(daemonPid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; } }
    try { await app?.close(); } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  console.log(`Archive OK: bundled daemon ${version}, desktop entry point and rendered workbench`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
