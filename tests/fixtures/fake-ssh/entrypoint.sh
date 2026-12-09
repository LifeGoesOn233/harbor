#!/usr/bin/env bash
set -euo pipefail

SSH_DIR="/home/harbor/.ssh"
WS_DIR="/home/harbor/workspace"

mkdir -p "$SSH_DIR"
if [[ -n "${HARBOR_TEST_PUBKEY:-}" ]]; then
  printf '%s\n' "$HARBOR_TEST_PUBKEY" > "$SSH_DIR/authorized_keys"
elif [[ -f /keys/authorized_keys ]]; then
  cp /keys/authorized_keys "$SSH_DIR/authorized_keys"
else
  echo "HARBOR_TEST_PUBKEY or /keys/authorized_keys must be provided" >&2
  exit 1
fi
chmod 700 "$SSH_DIR"
chmod 600 "$SSH_DIR/authorized_keys"
chown -R harbor:harbor "$SSH_DIR"

mkdir -p "$WS_DIR/src" "$WS_DIR/data"

cat > "$WS_DIR/README.md" <<'EOF'
# Harbor Remote Workspace Fixture
Line 2: Remote documentation overview
Line 3: Zero-invasion SFTP browsing
Line 4: Multiplexed OpenSSH ControlMaster
Line 5: Interactive remote PTY shell
Line 6: Remote commands and port forwards
Line 7: Binary and truncation checks
Line 8: End of README fixture
Line 9: Reserved for E2E
Line 10: Done
EOF

cat > "$WS_DIR/src/app.py" <<'EOF'
def harbor_remote_hello():
    return "remote-ok"


if __name__ == "__main__":
    print(harbor_remote_hello())
EOF

python3 - <<'PY'
from pathlib import Path

ws = Path("/home/harbor/workspace")
(ws / "data" / "blob.bin").write_bytes(b"\x00\x01\x02HARBOR_BIN\x00\xff")
# > 512 KiB (MAX_PREVIEW_BYTES) so SFTP read flags truncated=True
(ws / "data" / "large.log").write_text(("HARBOR_LARGE_LOG_LINE\n" * 28000), encoding="utf-8")
PY

chown -R harbor:harbor "$WS_DIR"

if [ ! -d "$WS_DIR/.git" ]; then
  su - harbor -c "git -C '$WS_DIR' init -b main >/dev/null 2>&1 || git -C '$WS_DIR' init >/dev/null 2>&1"
  su - harbor -c "git -C '$WS_DIR' config user.email 'e2e@harbor.local'"
  su - harbor -c "git -C '$WS_DIR' config user.name 'Harbor E2E'"
  su - harbor -c "git -C '$WS_DIR' add README.md src/app.py data/blob.bin data/large.log"
  su - harbor -c "git -C '$WS_DIR' commit -m 'init fake ssh repo' >/dev/null 2>&1"
  # Leave an unstaged modification in src/app.py for Wave 2 SSH NodeCore Git diff verification.
  printf '\n# harbor-ssh-git-diff\n' >> "$WS_DIR/src/app.py"
  chown harbor:harbor "$WS_DIR/src/app.py"
fi

# Lightweight local-only HTTP target inside the container for ssh -N -L port-forward verification
python3 - <<'PY' &
import http.server
import json

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({
            "status": "ok",
            "service": "harbor-fake-ssh-http",
            "port": 8080,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass

http.server.HTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
PY

exec /usr/sbin/sshd -D -e
