import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const daemonUrl = process.env.HARBOR_DAEMON_URL || "http://127.0.0.1:4747";
const daemonWsUrl = daemonUrl.replace(/^http/, "ws");
const webPort = Number(process.env.HARBOR_WEB_PORT || 5173);

export default defineConfig({
  base: "./",
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      "/api": {
        target: daemonUrl,
        changeOrigin: true,
      },
      "/ws": {
        target: daemonWsUrl,
        ws: true,
      },
    },
  },
});
