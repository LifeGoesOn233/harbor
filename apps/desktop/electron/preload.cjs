const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

const host = process.env.HARBOR_HOST || "127.0.0.1";
const port = Number(process.env.HARBOR_PORT || 4747);

contextBridge.exposeInMainWorld("__HARBOR_DESKTOP__", {
  runtime: "electron",
  platform: process.platform,
  remoteHub: process.env.HARBOR_REMOTE_HUB === "1",
  daemonUrl: `http://${host}:${port}`,
  daemon: {
    getStatus: () => ipcRenderer.invoke("harbor:get-daemon-status"),
    retry: () => ipcRenderer.invoke("harbor:retry-daemon"),
    startLocal: () => ipcRenderer.invoke("harbor:start-local-daemon"),
  },
  notify: (payload) => {
    ipcRenderer.send("harbor:notify", payload);
  },
  onNotificationClick: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("harbor:focus-session", handler);
    return () => ipcRenderer.removeListener("harbor:focus-session", handler);
  },
  windowControls: {
    minimize: () => ipcRenderer.send("harbor:win-minimize"),
    toggleMaximize: () => ipcRenderer.send("harbor:win-toggle-maximize"),
    close: () => ipcRenderer.send("harbor:win-close"),
    isMaximized: () => ipcRenderer.invoke("harbor:win-is-maximized"),
    onMaximizedChange: (cb) => {
      const handler = (_event, maximized) => cb(Boolean(maximized));
      ipcRenderer.on("harbor:win-maximized", handler);
      return () => ipcRenderer.removeListener("harbor:win-maximized", handler);
    },
    onResizeStateChange: (cb) => {
      const handler = (_event, resizing) => cb(Boolean(resizing));
      ipcRenderer.on("harbor:win-resize-state", handler);
      return () => ipcRenderer.removeListener("harbor:win-resize-state", handler);
    },
  },
  zoom: {
    getFactor: () => webFrame.getZoomFactor(),
    setFactor: (factor) => {
      const clamped = Math.max(0.75, Math.min(1.6, Number(factor) || 1));
      webFrame.setZoomFactor(clamped);
    },
  },
  dialog: {
    pickDirectory: (defaultPath) => ipcRenderer.invoke("harbor:pick-directory", defaultPath),
  },
  shell: {
    showItemInFolder: (targetPath) => ipcRenderer.invoke("harbor:show-item-in-folder", targetPath),
    openPath: (targetPath) => ipcRenderer.invoke("harbor:open-path", targetPath),
  },
  files: {
    getPathForFile: (file) => webUtils.getPathForFile(file),
  },
});
