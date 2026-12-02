const { contextBridge, ipcRenderer } = require("electron");

const host = process.env.HARBOR_HOST || "127.0.0.1";
const port = Number(process.env.HARBOR_PORT || 4747);

contextBridge.exposeInMainWorld("__HARBOR_DESKTOP__", {
  runtime: "electron",
  daemonUrl: `http://${host}:${port}`,
  notify: (payload) => {
    ipcRenderer.send("harbor:notify", payload);
  },
  onNotificationClick: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("harbor:focus-session", handler);
    return () => ipcRenderer.removeListener("harbor:focus-session", handler);
  },
});
