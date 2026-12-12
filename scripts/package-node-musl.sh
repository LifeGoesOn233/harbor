#!/usr/bin/env bash
# Package a static Linux musl harbor-node binary matching ssh_bootstrap.rs naming.
set -euo pipefail

tag=${1:?release tag required (e.g. v0.2.1)}
arch=${2:?arch required (x86_64 or aarch64)}
bin_path=${3:?path to built harbor-daemon binary required}
out=${4:?output directory required}

[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]
[[ $arch =~ ^(x86_64|aarch64)$ ]]
[[ -x "$bin_path" ]]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

mkdir -p "$out"
out=$(cd "$out" && pwd)

archive_name="harbor-node-$tag-linux-$arch-musl"
inner_bin="harbor-daemon-linux-$arch-musl"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
root="$tmp/$archive_name"
mkdir -p "$root"
cp "$bin_path" "$root/$inner_bin"
chmod 755 "$root/$inner_bin"
cp "$REPO_ROOT/LICENSE" "$REPO_ROOT/README.md" "$root/"

COPYFILE_DISABLE=1 tar -C "$tmp" -czf "$out/$archive_name.tar.gz" "$archive_name"
(
  cd "$out"
  if command -v sha256sum >/dev/null; then
    sha256sum "$archive_name.tar.gz"
  else
    shasum -a 256 "$archive_name.tar.gz"
  fi
) > "$out/$archive_name.tar.gz.sha256"
