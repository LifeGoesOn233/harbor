#!/usr/bin/env bash
set -euo pipefail

mkdir -p /workspace/remote-proj/src /tmp/harbor-node-data

if [ ! -d /workspace/remote-proj/.git ]; then
  git -C /workspace/remote-proj init -b main >/dev/null 2>&1 || git -C /workspace/remote-proj init >/dev/null 2>&1
  git -C /workspace/remote-proj config user.email "e2e@harbor.local"
  git -C /workspace/remote-proj config user.name "Harbor E2E"

  cat <<'EOF' > /workspace/remote-proj/README.md
# Harbor Remote Node Fixture

Served from `harbor-daemon --mode node` inside an isolated Docker bridge network.
EOF

  cat <<'EOF' > /workspace/remote-proj/src/remote.rs
pub fn hello() -> &'static str {
    "remote"
}
EOF

  git -C /workspace/remote-proj add README.md src/remote.rs
  git -C /workspace/remote-proj commit -m "init remote node fixture" >/dev/null 2>&1

  # Leave an unstaged change for remote Git status/diff assertions.
  printf '\n// remote-node-unstaged-diff\n' >> /workspace/remote-proj/src/remote.rs
fi

if [ ! -x /usr/local/bin/harbor-daemon ]; then
  echo "Missing bind-mounted /usr/local/bin/harbor-daemon" >&2
  exit 1
fi

exec /usr/local/bin/harbor-daemon \
  --mode node \
  --host 0.0.0.0 \
  --port 4748 \
  --data-dir /tmp/harbor-node-data
