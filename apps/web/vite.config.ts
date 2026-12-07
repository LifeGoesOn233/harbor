import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const daemonUrl = process.env.HARBOR_DAEMON_URL || "http://127.0.0.1:4747";
const daemonWsUrl = daemonUrl.replace(/^http/, "ws");
const webPort = Number(process.env.HARBOR_WEB_PORT || 5173);
const isE2e = process.env.HARBOR_E2E === "1";

// Strip unused local enum init in @xterm/xterm@6.0.0 requestMode() that Rollup/esbuild
// minifies to `void 0||(n={})`, causing ReferenceError on DECRQM (`ESC[?2026$p`) in strict ESM.
function fixXtermRequestModePlugin(): Plugin {
  return {
    name: "fix-xterm-request-mode",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@xterm/xterm/lib/xterm.mjs")) return null;
      const patched = code.replace(
        /requestMode\(([^)]*)\)\{let ([a-zA-Z_$][a-zA-Z0-9_$]*);\(([^;]+)\)\(\2\|\|=\{\}\);/,
        "requestMode($1){",
      );
      return patched === code ? null : { code: patched, map: null };
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [fixXtermRequestModePlugin(), react()],
  clearScreen: false,
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@xterm/")) return "xterm";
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
