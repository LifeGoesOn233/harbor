import crypto from "node:crypto";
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

function sha256Base64(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("base64");
}

export function buildSequenceRendererHtml(mermaidJs: string, bootstrapJs: string): string {
  // Normalize CRLF/CR to LF so HTML parser text matches the computed SHA-256 across OSes.
  const normMermaid = mermaidJs.replace(/\r\n?/g, "\n");
  const normBootstrap = bootstrapJs.replace(/\r\n?/g, "\n");
  if (/<\/script/i.test(normMermaid) || /<\/script/i.test(normBootstrap)) {
    throw new Error("sequence-renderer script contains forbidden </script sequence");
  }
  const mermaidHash = sha256Base64(normMermaid);
  const bootstrapHash = sha256Base64(normBootstrap);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'sha256-${mermaidHash}' 'sha256-${bootstrapHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
    />
  </head>
  <body>
    <script>${normMermaid}</script>
    <script>${normBootstrap}</script>
  </body>
</html>
`;
}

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
 * cleanly under strict `script-src 'self'` main-window CSP with offline hash-pinned scripts.
 */
export function sequenceRendererAssetsPlugin(): Plugin {
  let renderedHtml: string | null = null;

  function loadHtml() {
    if (renderedHtml === null) {
      const mermaidPath = require.resolve("@mermaid-js/tiny/dist/mermaid.tiny.js");
      const bootstrapPath = path.join(__dirname, "src/utils/sequenceRendererBootstrap.js");
      const mermaidJs = fs.readFileSync(mermaidPath, "utf8");
      const bootstrapJs = fs.readFileSync(bootstrapPath, "utf8");
      renderedHtml = buildSequenceRendererHtml(mermaidJs, bootstrapJs);
    }
    return renderedHtml;
  }

  return {
    name: "sequence-renderer-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?", 1)[0];
        if (reqPath === "/sequence-renderer/index.html") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(loadHtml());
          return;
        }
        next();
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "sequence-renderer/index.html",
        source: loadHtml(),
      });
    },
  };
}
