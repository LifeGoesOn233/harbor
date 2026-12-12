#!/usr/bin/env bash
# Smoke-test SSH Hub deployment using a packaged harbor-node musl archive against Docker fake-ssh.
set -euo pipefail

archive=${1:?path to harbor-node-<tag>-linux-<arch>-musl.tar.gz required}
tag=${2:?release tag required (e.g. v0.2.1)}
hub_bin=${3:?path to harbor-daemon Hub binary required}
require_static=${4:-}

[[ -f "$archive" ]]
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ -x "$hub_bin" ]]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ver="${tag#v}"
archive_dir="$(cd "$(dirname "$archive")" && pwd)"
archive_base="$(basename "$archive")"
sha_path="$archive_dir/$archive_base.sha256"
[[ -f "$sha_path" ]]

# Verify archive checksum using pure Node crypto for cross-platform safety.
node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [shaFile, dir] = process.argv.slice(1);
for (const line of fs.readFileSync(shaFile, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
  const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
  if (!m) throw new Error("Invalid sha256 line: " + line);
  const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, m[2].trim()))).digest("hex");
  if (actual !== m[1].toLowerCase()) throw new Error("Checksum mismatch for " + m[2]);
}
' "$sha_path" "$archive_dir"

tmp=$(mktemp -d /tmp/hb-musl-smoke-XXXXXX)
container_name="harbor-musl-smoke-$(node -e 'console.log(require("node:crypto").randomBytes(4).toString("hex"))')"
daemon_pid=""
cleanup() {
  if [[ -n "$daemon_pid" ]]; then
    kill -TERM "$daemon_pid" 2>/dev/null || true
    wait "$daemon_pid" 2>/dev/null || true
  fi
  docker rm -f "$container_name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# Extract archive binary into HARBOR_NODE_BIN_DIR/v<ver>/ matching resolve_local_node_binary().
extract_dir="$tmp/extract"
bin_cache="$tmp/node-bins"
mkdir -p "$extract_dir" "$bin_cache/v$ver"
tar -xzf "$archive" -C "$extract_dir"
node_bin=$(find "$extract_dir" -maxdepth 2 -type f -name 'harbor-daemon-linux-*-musl' | head -n 1)
[[ -n "$node_bin" && -f "$node_bin" ]]
chmod 755 "$node_bin"
if [[ "$require_static" == "--require-static" ]]; then
  file "$node_bin" | grep -iE 'statically linked|static-pie' >/dev/null
fi
local_sha=$(node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$node_bin")
cp "$node_bin" "$bin_cache/v$ver/$(basename "$node_bin")"
chmod 755 "$bin_cache/v$ver/$(basename "$node_bin")"

# Build & start Docker fake-ssh container (defaults to ubuntu:24.04 on CI; matches 22.04 locally when 24.04 is uncached).
base_image="${HARBOR_TEST_BASE_IMAGE:-}"
if [[ -z "$base_image" ]]; then
  if docker image inspect ubuntu:24.04 >/dev/null 2>&1; then
    base_image="ubuntu:24.04"
  elif grep -q 'VERSION_ID="22.04"' /etc/os-release 2>/dev/null; then
    base_image="ubuntu:22.04"
  else
    base_image="ubuntu:24.04"
  fi
fi
docker build --build-arg "BASE_IMAGE=$base_image" -t harbor-fake-ssh:test "$REPO_ROOT/tests/fixtures/fake-ssh" >/dev/null
mkdir -p "$tmp/cm" "$tmp/data"
chmod 700 "$tmp/cm"
ssh-keygen -t ed25519 -N "" -q -f "$tmp/id_ed25519"
pubkey=$(cat "$tmp/id_ed25519.pub")
docker run -d --rm -p 127.0.0.1:0:22 -e "HARBOR_TEST_PUBKEY=$pubkey" --name "$container_name" harbor-fake-ssh:test >/dev/null
mapped_port=$(docker port "$container_name" 22 | sed -n 's/.*:\([0-9]*\)$/\1/p' | head -n 1)
[[ -n "$mapped_port" ]]

cat > "$tmp/ssh_config" <<EOF
Host fake-gpu
  HostName 127.0.0.1
  Port $mapped_port
  User harbor
  IdentityFile $tmp/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
  LogLevel ERROR
EOF
chmod 600 "$tmp/ssh_config"

for _ in $(seq 1 40); do
  if ssh -F "$tmp/ssh_config" -o BatchMode=yes -o ConnectTimeout=2 fake-gpu echo READY >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

# Pick a free TCP port for the isolated Hub daemon and launch from a separate directory/filename
# so current_exe() fallback cannot mask HARBOR_NODE_BIN_DIR lookup.
hub_port=$(node -e 'const n=require("node:net"),s=n.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')
mkdir -p "$tmp/runner" "$tmp/empty-home"
hub_runner="$tmp/runner/harbor-hub-smoke"
cp "$hub_bin" "$hub_runner"
chmod 755 "$hub_runner"
env -u HARBOR_NODE_BINARY \
  HOME="$tmp/empty-home" \
  HARBOR_HOST=127.0.0.1 \
  HARBOR_PORT="$hub_port" \
  HARBOR_DATA_DIR="$tmp/data" \
  HARBOR_SSH_CONFIG="$tmp/ssh_config" \
  HARBOR_SSH_CONTROL_DIR="$tmp/cm" \
  HARBOR_NODE_BIN_DIR="$bin_cache" \
  "$hub_runner" >"$tmp/hub.log" 2>&1 &
daemon_pid=$!

for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$hub_port/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
curl -fsS "http://127.0.0.1:$hub_port/api/health" >/dev/null

# Register project at ssh:fake-gpu and spawn a session running over uploaded archive binary.
proj_json=$(curl -fsS -X POST "http://127.0.0.1:$hub_port/api/projects" \
  -H 'Content-Type: application/json' \
  -d '{"name":"musl-smoke","root_path":"/home/harbor/workspace","node":{"kind":"ssh","ssh_host":"fake-gpu"}}')
proj_id=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$proj_json")

sess_json=$(curl -fsS -X POST "http://127.0.0.1:$hub_port/api/sessions" \
  -H 'Content-Type: application/json' \
  -d "{\"project_id\":\"$proj_id\",\"node\":{\"kind\":\"ssh\",\"ssh_host\":\"fake-gpu\"},\"root_path\":\"/home/harbor/workspace\",\"command\":\"/bin/sh\",\"args\":[\"-c\",\"echo MUSL_DEPLOY_SMOKE_OK && sleep 2\"],\"cols\":80,\"rows\":24}")
sess_id=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$sess_json")

# Verify session output via /api/sessions/{id}/tail and verify remote binary SHA-256 matches archive binary.
tail_ok=0
for _ in $(seq 1 40); do
  tail_out=$(curl -fsS "http://127.0.0.1:$hub_port/api/sessions/$sess_id/tail?max_bytes=4096&strip_ansi=true" || true)
  if [[ "$tail_out" == *"MUSL_DEPLOY_SMOKE_OK"* ]]; then
    tail_ok=1
    break
  fi
  sleep 0.25
done
[[ "$tail_ok" -eq 1 ]]

remote_sha=$(docker exec "$container_name" sha256sum "/home/harbor/.local/share/harbor/bin/harbor-daemon-$ver" | awk '{print $1}')
[[ "$remote_sha" == "$local_sha" ]]

echo "musl SSH deploy smoke OK (archive=$archive_base, remote_sha=$remote_sha)"
