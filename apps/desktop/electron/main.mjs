import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, protocol, session, shell } from "electron";
import { createDaemonBootstrapController, probeHubHealth } from "./daemonBootstrap.mjs";
import {
  isAllowedMainWindowUrl,
  isAllowedPermissionCheck,
  isAllowedPermissionRequest,
  isAllowedSubframeNavigation,
  shouldOpenExternalWindow,
} from "./permissions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const PROD_HTML_PATH = path.resolve(__dirname, "../../web/dist/index.html");

const DAEMON_HOST = process.env.HARBOR_HOST || "127.0.0.1";
const DAEMON_PORT = Number(process.env.HARBOR_PORT || 4747);
const DEV_URL = process.env.HARBOR_DEV_URL;

const bootstrapController = createDaemonBootstrapController(() => ({
  host: DAEMON_HOST,
  port: DAEMON_PORT,
  devUrl: DEV_URL,
  repoRoot,
  resourcesPath: process.resourcesPath || "",
  onStatusChange: (status) => {
    if (!status.ok) {
      console.warn(`[harbor-desktop] ${status.message}`);
    }
  },
}));

async function refreshDaemonBootstrap() {
  return bootstrapController.refresh();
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

function focusOrReopenForNotification(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  const win = mainWindow;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const focusPayload = {
    hubId: payload.hubId,
    hubUrl: payload.hubUrl,
    projectId: payload.projectId,
    sessionId: payload.sessionId,
  };
  if (!win.webContents.isLoading()) {
    win.webContents.send("harbor:focus-session", focusPayload);
  } else {
    win.webContents.once("did-finish-load", () => {
      if (!win.isDestroyed()) {
        win.webContents.send("harbor:focus-session", focusPayload);
      }
    });
  }
}

function isMainFrameEvent(event) {
  return Boolean(
    mainWindow &&
      event?.senderFrame &&
      event.senderFrame === mainWindow.webContents.mainFrame,
  );
}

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

  let windowResizing = false;
  let resizeFallbackTimer = null;
  const endWindowResize = () => {
    if (resizeFallbackTimer !== null) {
      clearTimeout(resizeFallbackTimer);
      resizeFallbackTimer = null;
    }
    if (!windowResizing) return;
    windowResizing = false;
    if (!win.isDestroyed()) {
      win.webContents.send("harbor:win-resize-state", false);
    }
  };
  win.on("will-resize", () => {
    if (!windowResizing) {
      windowResizing = true;
      if (!win.isDestroyed()) {
        win.webContents.send("harbor:win-resize-state", true);
      }
    }
    if (resizeFallbackTimer !== null) {
      clearTimeout(resizeFallbackTimer);
    }
    resizeFallbackTimer = setTimeout(endWindowResize, 1500);
  });
  win.on("resized", endWindowResize);

  const prodHtmlPath = PROD_HTML_PATH;

  win.webContents.on("will-frame-navigate", (details) => {
    const initiatorUrl = details.initiator?.url || "";
    if (
      isAllowedSubframeNavigation({
        url: details.url,
        isMainFrame: details.isMainFrame,
        initiatorUrl,
        devUrl: DEV_URL,
        prodHtmlPath,
      })
    ) {
      return;
    }
    details.preventDefault();
    if (details.isMainFrame) {
      try {
        const target = new URL(details.url);
        if (
          (target.protocol === "http:" || target.protocol === "https:") &&
          (!initiatorUrl || isAllowedMainWindowUrl(initiatorUrl, { devUrl: DEV_URL, prodHtmlPath }))
        ) {
          void shell.openExternal(details.url);
        }
      } catch {
        // Ignore malformed URLs after preventing navigation.
      }
    }
  });

  win.webContents.on("will-navigate", (event, url) => {
    try {
      const target = new URL(url);
      if (isAllowedMainWindowUrl(url, { devUrl: DEV_URL, prodHtmlPath })) return;
      event.preventDefault();
      if (target.protocol === "http:" || target.protocol === "https:") {
        void shell.openExternal(url);
      }
    } catch {
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler((details) => {
    if (
      shouldOpenExternalWindow({
        url: details.url,
        disposition: details.disposition,
        referrerUrl: details.referrer?.url || "",
        hasPostBody: Boolean(details.postBody),
        devUrl: DEV_URL,
        prodHtmlPath,
      })
    ) {
      void shell.openExternal(details.url);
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
    void win.loadFile(prodHtmlPath);
  }

  win.on("closed", () => {
    if (resizeFallbackTimer !== null) {
      clearTimeout(resizeFallbackTimer);
      resizeFallbackTimer = null;
    }
    windowResizing = false;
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

protocol.registerSchemesAsPrivileged([
  {
    scheme: "harbor-renderer",
    privileges: { standard: true, supportFetchAPI: false, corsEnabled: false },
  },
]);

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
    session.defaultSession.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin, details) =>
        isAllowedPermissionCheck({
          permission,
          isMainWindow: Boolean(mainWindow && webContents === mainWindow.webContents),
          mainFrameUrl: webContents?.getURL?.() || "",
          requestingOrigin,
          details,
          devUrl: DEV_URL,
          prodHtmlPath: PROD_HTML_PATH,
        }),
    );
    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        callback(
          isAllowedPermissionRequest({
            permission,
            isMainWindow: Boolean(mainWindow && webContents === mainWindow.webContents),
            mainFrameUrl: webContents?.getURL?.() || "",
            details,
            devUrl: DEV_URL,
            prodHtmlPath: PROD_HTML_PATH,
          }),
        );
      },
    );

    const rendererAssets = new Map([
      [
        "/index.html",
        [
          path.resolve(__dirname, "../../web/dist/sequence-renderer/index.html"),
          "text/html; charset=utf-8",
        ],
      ],
    ]);

    protocol.handle("harbor-renderer", (request) => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== "sequence") {
          return new Response("Not found", { status: 404 });
        }
        const entry = rendererAssets.get(url.pathname);
        if (!entry) {
          return new Response("Not found", { status: 404 });
        }
        const [filePath, contentType] = entry;
        return new Response(fs.readFileSync(filePath), {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    });

    ipcMain.on("harbor:notify", (event, payload) => {
      if (!isMainFrameEvent(event)) return;
      if (!payload || !Notification.isSupported()) return;
      const notification = new Notification({
        title: String(payload.title || "Harbor"),
        body: String(payload.body || ""),
      });
      notification.on("click", () => {
        focusOrReopenForNotification(payload);
      });
      notification.show();
    });

    ipcMain.on("harbor:win-minimize", (event) => {
      if (!isMainFrameEvent(event)) return;
      mainWindow?.minimize();
    });
    ipcMain.on("harbor:win-toggle-maximize", (event) => {
      if (!isMainFrameEvent(event)) return;
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    });
    ipcMain.on("harbor:win-close", (event) => {
      if (!isMainFrameEvent(event)) return;
      mainWindow?.close();
    });
    ipcMain.handle("harbor:win-is-maximized", (event) => {
      if (!isMainFrameEvent(event)) return false;
      return Boolean(mainWindow?.isMaximized());
    });

    ipcMain.handle("harbor:pick-directory", async (event, defaultPath) => {
      if (!isMainFrameEvent(event)) return null;
      const candidate =
        typeof defaultPath === "string" && defaultPath.trim().length > 0 ? defaultPath.trim() : "";
      const startPath = candidate && fs.existsSync(candidate) ? candidate : undefined;
      const res = await dialog.showOpenDialog(mainWindow ?? undefined, {
        defaultPath: startPath,
        properties: ["openDirectory", "createDirectory"],
      });
      return res.canceled ? null : (res.filePaths[0] ?? null);
    });

    ipcMain.handle("harbor:show-item-in-folder", (event, targetPath) => {
      if (!isMainFrameEvent(event)) return "Unauthorized IPC sender";
      if (typeof targetPath !== "string" || !path.isAbsolute(targetPath) || !fs.existsSync(targetPath)) {
        return "File does not exist";
      }
      shell.showItemInFolder(targetPath);
      return null;
    });

    ipcMain.handle("harbor:open-path", async (event, targetPath) => {
      if (!isMainFrameEvent(event)) return "Unauthorized IPC sender";
      const candidate =
        typeof targetPath === "string" && path.isAbsolute(targetPath) ? targetPath : "";
      if (!candidate || !fs.existsSync(candidate)) {
        return "Path does not exist";
      }
      const err = await shell.openPath(candidate);
      return err || null;
    });

    ipcMain.handle("harbor:get-daemon-status", (event) => {
      if (!isMainFrameEvent(event)) return null;
      return bootstrapController.getStatus();
    });

    ipcMain.handle("harbor:retry-daemon", async (event) => {
      if (!isMainFrameEvent(event)) return null;
      return probeHubHealth(DAEMON_HOST, DAEMON_PORT, { timeoutMs: 1500 });
    });

    ipcMain.handle("harbor:start-local-daemon", async (event) => {
      if (!isMainFrameEvent(event)) return null;
      return refreshDaemonBootstrap();
    });

    configureMenu();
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
