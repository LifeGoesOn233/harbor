import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "media-src 'self' data: blob: http: https:",
  "font-src 'self' data:",
  "connect-src 'self' http: https: ws: wss:",
  "frame-src 'self' http: https: harbor-renderer: data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const SEQUENCE_RENDERER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'self' http: https: harbor-renderer:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
    />
  </head>
  <body>
    <script src="./mermaid.tiny.js"></script>
    <script src="./bootstrap.js"></script>
  </body>
</html>
`;

const XTERM_MODULE_SUBSTR = "@xterm/xterm/lib/xterm.mjs";
const XTERM_REQUEST_MODE_RE =
  /requestMode\(([^)]*)\)\{let ([a-zA-Z_$][a-zA-Z0-9_$]*);\(([^;]+)\)\(\2\|\|=\{\}\);/;

/**
 * Strip unused local enum init in @xterm/xterm@6.0.0 requestMode() that Rollup/esbuild
 * minifies to `void 0||(n={})`, causing ReferenceError on DECRQM (`ESC[?2026$p`) in strict ESM.
 * Fails loudly if the regex fails OR if the target module is never processed in production build.
 */
export function createFixXtermRequestModePlugin(opts?: {
  targetPath?: string;
  pattern?: RegExp;
}): Plugin {
  const targetPath = opts?.targetPath ?? XTERM_MODULE_SUBSTR;
  const pattern = opts?.pattern ?? XTERM_REQUEST_MODE_RE;
  let isBuild = false;
  let appliedPatch = false;

  return {
    name: "fix-xterm-request-mode",
    enforce: "pre",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    buildStart() {
      appliedPatch = false;
    },
    transform(code, id) {
      const normalizedId = id.replaceAll("\\", "/");
      if (!normalizedId.includes(targetPath)) return null;
      const patched = code.replace(pattern, "requestMode($1){");
      if (patched === code) {
        this.error(
          `fix-xterm-request-mode failed to match requestMode() in ${id} — update the regex for the installed @xterm/xterm version`,
        );
      }
      appliedPatch = true;
      return { code: patched, map: null };
    },
    buildEnd(error) {
      if (!error && isBuild && !appliedPatch) {
        this.error(
          `fix-xterm-request-mode did not process any module matching "${targetPath}" during production build — verify @xterm/xterm entry path`,
        );
      }
    },
  };
}

export function productionCspPlugin(): Plugin {
  return {
    name: "production-csp",
    apply: "build",
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: PRODUCTION_CSP,
          },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

/**
 * Serves & bundles the standalone sandboxed Mermaid sequence diagram renderer so it works
 * cleanly under strict `script-src 'self'` main-window CSP without inline srcdoc scripts.
 */
export function sequenceRendererAssetsPlugin(): Plugin {
  let mermaidJs: string | null = null;
  let bootstrapJs: string | null = null;

  function loadAssets() {
    if (mermaidJs === null) {
      const mermaidPath = require.resolve("@mermaid-js/tiny/dist/mermaid.tiny.js");
      mermaidJs = fs.readFileSync(mermaidPath, "utf8");
    }
    if (bootstrapJs === null) {
      const bootstrapPath = path.join(__dirname, "src/utils/sequenceRendererBootstrap.js");
      bootstrapJs = fs.readFileSync(bootstrapPath, "utf8");
    }
    return { mermaidJs, bootstrapJs };
  }

  return {
    name: "sequence-renderer-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?", 1)[0];
        if (reqPath === "/sequence-renderer/index.html") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(SEQUENCE_RENDERER_HTML);
          return;
        }
        if (reqPath === "/sequence-renderer/mermaid.tiny.js") {
          const { mermaidJs: bundle } = loadAssets();
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
          res.end(bundle);
          return;
        }
        if (reqPath === "/sequence-renderer/bootstrap.js") {
          const { bootstrapJs: boot } = loadAssets();
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
          res.end(boot);
          return;
        }
        next();
      });
    },
    generateBundle() {
      const { mermaidJs: bundle, bootstrapJs: boot } = loadAssets();
      this.emitFile({
        type: "asset",
        fileName: "sequence-renderer/index.html",
        source: SEQUENCE_RENDERER_HTML,
      });
      this.emitFile({
        type: "asset",
        fileName: "sequence-renderer/mermaid.tiny.js",
        source: bundle,
      });
      this.emitFile({
        type: "asset",
        fileName: "sequence-renderer/bootstrap.js",
        source: boot,
      });
    },
  };
}
