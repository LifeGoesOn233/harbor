#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(REPO_ROOT, "apps", "web", "dist");
const INDEX_HTML = path.join(DIST_DIR, "index.html");
const MAX_INITIAL_JS_BYTES = 1_100_000;

if (!fs.existsSync(INDEX_HTML)) {
  console.error(`Missing production HTML at ${INDEX_HTML}. Run: pnpm build:web`);
  process.exit(1);
}

const html = fs.readFileSync(INDEX_HTML, "utf8");
const refs = new Set();

for (const match of html.matchAll(/<script\b[^>]*\bsrc="([^"]+\.js)"/gi)) {
  refs.add(match[1]);
}
for (const match of html.matchAll(
  /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+\.js)"|<link\b[^>]*\bhref="([^"]+\.js)"[^>]*\brel="modulepreload"/gi,
)) {
  refs.add(match[1] || match[2]);
}

if (refs.size === 0) {
  console.error("No <script> or modulepreload JS references found in apps/web/dist/index.html");
  process.exit(1);
}

let totalBytes = 0;
const breakdown = [];
const forbidden = [];

for (const rawRef of refs) {
  const rel = rawRef.replace(/^\.\//, "");
  const fullPath = path.join(DIST_DIR, rel);
  if (!fs.existsSync(fullPath)) {
    console.error(`Referenced JS asset does not exist: ${fullPath}`);
    process.exit(1);
  }
  const bytes = fs.statSync(fullPath).size;
  totalBytes += bytes;
  breakdown.push({ rel, bytes });
  if (/(^|\/)(markdown|codemirror|PreviewStage|addon-webgl)-/i.test(rel)) {
    forbidden.push(rel);
  }
}

breakdown.sort((a, b) => b.bytes - a.bytes);
console.log("Initial production HTML JS assets:");
for (const item of breakdown) {
  console.log(`  - ${item.rel}: ${(item.bytes / 1000).toFixed(2)} kB (${item.bytes} B)`);
}
console.log(`Total initial JS: ${(totalBytes / 1000).toFixed(2)} kB (${totalBytes} B) / limit ${(MAX_INITIAL_JS_BYTES / 1000).toFixed(0)} kB`);

if (forbidden.length > 0) {
  console.error(`Forbidden lazy preview/editor/WebGL chunks found in initial HTML preloads: ${forbidden.join(", ")}`);
  process.exit(1);
}
if (totalBytes >= MAX_INITIAL_JS_BYTES) {
  console.error(`Initial JS bundle ${totalBytes} B exceeds limit ${MAX_INITIAL_JS_BYTES} B`);
  process.exit(1);
}
