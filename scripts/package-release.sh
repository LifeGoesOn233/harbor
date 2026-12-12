#!/usr/bin/env bash
# Package an already-built native daemon, CLI and web client. Electron is external.
set -euo pipefail
tag=${1:?release tag required}
platform=${2:?platform required}
out=${3:?output directory required}
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && $platform =~ ^(linux-x64|macos-arm64)$ ]]
mkdir -p "$out"
out=$(cd "$out" && pwd)
name=harbor-$tag-$platform
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
root=$tmp/$name
mkdir -p "$root"/{apps/desktop/electron,apps/web}
cp target/release/{harbor,harbor-daemon} "$root/"
cp -R apps/web/dist "$root/apps/web/"
cp -R apps/desktop/icons "$root/apps/desktop/"
cp apps/desktop/electron/{main.mjs,preload.cjs,daemonBootstrap.mjs,permissions.mjs} "$root/apps/desktop/electron/"
cp apps/desktop/package.json "$root/apps/desktop/"
cp LICENSE README.md CHANGELOG.md "$root/"
COPYFILE_DISABLE=1 tar -C "$tmp" -czf "$out/$name.tar.gz" "$name"
(cd "$out"; if command -v sha256sum >/dev/null; then sha256sum "$name.tar.gz"; else shasum -a 256 "$name.tar.gz"; fi) > "$out/$name.tar.gz.sha256"
