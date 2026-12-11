import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import {
  createFixXtermRequestModePlugin,
  productionCspPlugin,
  sequenceRendererAssetsPlugin,
} from "./vitePlugins";

const daemonUrl = process.env.HARBOR_DAEMON_URL || "http://127.0.0.1:4747";
const daemonWsUrl = daemonUrl.replace(/^http/, "ws");
const webPort = Number(process.env.HARBOR_WEB_PORT || 5173);
const isE2e = process.env.HARBOR_E2E === "1";

export default defineConfig({
  base: "./",
  plugins: [
    createFixXtermRequestModePlugin(),
    productionCspPlugin(),
    sequenceRendererAssetsPlugin(),
    react(),
  ],
  clearScreen: false,
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("commonjsHelpers") ||
            /[/\\]node_modules[/\\](?:\.pnpm[/\\])?(?:react|react-dom|scheduler|zustand|lucide-react)(?:[/\\@+]|$)/.test(
              id,
            )
          ) {
            return "vendor";
          }
          if (id.includes("@xterm/") && !id.includes("@xterm/addon-webgl")) return "xterm";
          if (
            (id.includes("@codemirror/") &&
              !id.includes("@codemirror/lang-") &&
              !id.includes("@codemirror/legacy-modes")) ||
            id.includes("@lezer/common") ||
            id.includes("@lezer/highlight") ||
            id.includes("@lezer/lr")
          ) {
            return "codemirror";
          }
          if (id.includes("highlight.js") || id.includes("marked") || id.includes("dompurify")) {
            return "markdown";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    allowedHosts: true,
    watch: {
      ignored: isE2e
        ? ["**/*"]
        : ["**/target/**", "**/artifacts/**", "**/test-results/**", "**/playwright-report/**"],
    },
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
