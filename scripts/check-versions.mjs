#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const tagIdx = args.indexOf("--tag");
const expectedTag = tagIdx >= 0 ? args[tagIdx + 1] : null;

const cargoToml = fs.readFileSync(path.join(REPO_ROOT, "Cargo.toml"), "utf8");
const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
if (!cargoMatch) {
  console.error("Failed to read workspace version from Cargo.toml");
  process.exit(1);
}
const cargoVersion = cargoMatch[1];

const webPkg = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "apps", "web", "package.json"), "utf8"),
);
const desktopPkg = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "apps", "desktop", "package.json"), "utf8"),
);

const versions = [
  ["Cargo.toml", cargoVersion],
  ["apps/web/package.json", webPkg.version],
  ["apps/desktop/package.json", desktopPkg.version],
];

for (const [file, ver] of versions) {
  if (!ver || ver !== cargoVersion) {
    console.error("Workspace version mismatch:");
    for (const [f, v] of versions) {
      console.error(`  - ${f}: ${v}`);
    }
    process.exit(1);
  }
}

if (expectedTag && `v${cargoVersion}` !== expectedTag) {
  console.error(`Expected tag v${cargoVersion}, got ${expectedTag}`);
  process.exit(1);
}

console.log(`Workspace versions aligned: v${cargoVersion}`);
