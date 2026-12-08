import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, shell } from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const DAEMON_HOST = process.env.HARBOR_HOST || "127.0.0.1";
const DAEMON_PORT = Number(process.env.HARBOR_PORT || 4747);
const DEV_URL = process.env.HARBOR_DEV_URL;

function probePort(host, port, timeoutMs = 150) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function findDaemonBinary() {
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const binName = `harbor-daemon${exeSuffix}`;
  const candidates = [
    path.join(repoRoot, "target", "release", binName),
    path.join(repoRoot, "target", "debug", binName),
    path.join(process.resourcesPath || "", binName),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return binName;
}

async function ensureDaemonRunning() {
  if (await probePort(DAEMON_HOST, DAEMON_PORT)) {
    return;
  }

  const bin = findDaemonBinary();
  try {
    const child = spawn(bin, [], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch {
    return;
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (await probePort(DAEMON_HOST, DAEMON_PORT)) {
      return;
    }
  }
}

function configureMenu() {
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "appMenu" },
        { role: "editMenu" },
        { role: "windowMenu" },
      ]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }
}

let mainWindow = null;

function createWindow() {
  const icon256 = path.resolve(__dirname, "../icons/icon.png");
  const icon128 = path.resolve(__dirname, "../icons/128x128.png");
  const iconPath = fs.existsSync(icon256) ? icon256 : icon128;
  const isMac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    title: "Harbor — Agent Development Environment",
    backgroundColor: "#0d0c0b",
    frame: isMac ? true : false,
    titleBarStyle: isMac ? "hiddenInset" : "hidden",
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.resolve(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.on("maximize", () => {
    win.webContents.send("harbor:win-maximized", true);
  });
  win.on("unmaximize", () => {
    win.webContents.send("harbor:win-maximized", false);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.webContents.on("before-input-event", (event, input) => {
    const isDevtoolsShortcut =
      input.type === "keyDown" &&
      (input.key === "F12" ||
        ((input.control || input.meta) && input.shift && input.key.toLowerCase() === "i"));
    if (isDevtoolsShortcut) {
      event.preventDefault();
      win.webContents.toggleDevTools();
    }
  });

  if (DEV_URL) {
    void win.loadURL(DEV_URL);
  } else {
    void win.loadFile(path.resolve(__dirname, "../../web/dist/index.html"));
  }

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
}

app.setName("Harbor");
if (process.platform === "linux" && typeof app.setDesktopName === "function") {
  app.setDesktopName("harbor.desktop");
}

const userDataDir = process.env.HARBOR_USER_DATA_DIR?.trim();
if (userDataDir) {
  app.setPath("userData", userDataDir);
} else {
  app.setPath("userData", path.join(app.getPath("appData"), "Harbor"));
}

const allowMultiInstance = process.env.HARBOR_ALLOW_MULTI_INSTANCE === "1";
const gotLock = allowMultiInstance ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    ipcMain.on("harbor:notify", (event, payload) => {
      if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) return;
      if (!payload || !Notification.isSupported()) return;
      const notification = new Notification({
        title: String(payload.title || "Harbor"),
        body: String(payload.body || ""),
      });
      notification.on("click", () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send("harbor:focus-session", {
            hubId: payload.hubId,
            hubUrl: payload.hubUrl,
            projectId: payload.projectId,
            sessionId: payload.sessionId,
          });
        }
      });
      notification.show();
    });

    ipcMain.on("harbor:win-minimize", () => {
      mainWindow?.minimize();
    });
    ipcMain.on("harbor:win-toggle-maximize", () => {
      if (!mainWindow) return;
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    });
    ipcMain.on("harbor:win-close", () => {
      mainWindow?.close();
    });
    ipcMain.handle("harbor:win-is-maximized", () => Boolean(mainWindow?.isMaximized()));

    ipcMain.handle("harbor:pick-directory", async (_event, defaultPath) => {
      const candidate =
        typeof defaultPath === "string" && defaultPath.trim().length > 0 ? defaultPath.trim() : "";
      const startPath = candidate && fs.existsSync(candidate) ? candidate : undefined;
      const res = await dialog.showOpenDialog(mainWindow ?? undefined, {
        defaultPath: startPath,
        properties: ["openDirectory", "createDirectory"],
      });
      return res.canceled ? null : (res.filePaths[0] ?? null);
    });

    ipcMain.handle("harbor:show-item-in-folder", (_event, targetPath) => {
      if (typeof targetPath !== "string" || !path.isAbsolute(targetPath) || !fs.existsSync(targetPath)) {
        return "File does not exist";
      }
      shell.showItemInFolder(targetPath);
      return null;
    });

    ipcMain.handle("harbor:open-path", async (_event, targetPath) => {
      const candidate =
        typeof targetPath === "string" && path.isAbsolute(targetPath) ? targetPath : "";
      if (!candidate || !fs.existsSync(candidate)) {
        return "Path does not exist";
      }
      const err = await shell.openPath(candidate);
      return err || null;
    });

    configureMenu();
    await ensureDaemonRunning();
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
