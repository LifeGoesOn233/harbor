#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
BIN_DIR="$HOME/.local/bin"
APPS_DIR="$XDG_DATA_HOME/applications"
ICON_ROOT="$XDG_DATA_HOME/icons/hicolor"

DESKTOP_FILE="$APPS_DIR/harbor.desktop"
DESKTOP_WRAPPER="$BIN_DIR/harbor-desktop"
CLI_SYMLINK="$BIN_DIR/harbor"
RELEASE_CLI="$REPO_ROOT/target/release/harbor"

escape_desktop_string() {
  local s="$1"
  s="${s//\\/\\\\}"
  printf '%s' "$s"
}

escape_desktop_exec_arg() {
  local s="$1"
  s="${s//\\/\\\\\\\\}"
  s="${s//\"/\\\\\"}"
  s="${s//\$/\\\\\$}"
  s="${s//\`/\\\\\`}"
  s="${s//%/%%}"
  printf '"%s"' "$s"
}

refresh_desktop_caches() {
  if command -v update-desktop-database >/dev/null 2>&1 && [[ -d "$APPS_DIR" ]]; then
    update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1 && [[ -d "$ICON_ROOT" ]]; then
    gtk-update-icon-cache -f -t "$ICON_ROOT" >/dev/null 2>&1 || true
  fi
}

if [[ "${1:-}" == "--uninstall" ]]; then
  rm -f "$DESKTOP_FILE" "$DESKTOP_WRAPPER"
  rm -f \
    "$ICON_ROOT/32x32/apps/harbor.png" \
    "$ICON_ROOT/128x128/apps/harbor.png" \
    "$ICON_ROOT/256x256/apps/harbor.png"
  if [[ -L "$CLI_SYMLINK" ]]; then
    EXPECTED_CLI="$(readlink -f "$RELEASE_CLI" 2>/dev/null || printf '%s' "$RELEASE_CLI")"
    RAW_TARGET="$(readlink "$CLI_SYMLINK" 2>/dev/null || true)"
    RESOLVED_TARGET="$(readlink -f "$CLI_SYMLINK" 2>/dev/null || true)"
    if [[ "$RAW_TARGET" == "$RELEASE_CLI" || ( -n "$RESOLVED_TARGET" && "$RESOLVED_TARGET" == "$EXPECTED_CLI" ) ]]; then
      rm -f "$CLI_SYMLINK"
    fi
  fi
  refresh_desktop_caches
  echo "Uninstalled Harbor desktop entry from $DESKTOP_FILE"
  exit 0
fi

ELECTRON_BIN="$REPO_ROOT/apps/desktop/node_modules/electron/dist/electron"
WEB_DIST="$REPO_ROOT/apps/web/dist/index.html"
RELEASE_DAEMON="$REPO_ROOT/target/release/harbor-daemon"

for required in "$ELECTRON_BIN" "$WEB_DIST" "$RELEASE_DAEMON"; do
  if [[ ! -e "$required" ]]; then
    echo "Missing build artifact: $required" >&2
    echo "Run 'just release-build' (and 'pnpm install' if needed) before installing." >&2
    exit 1
  fi
done

NODE_BIN_DIR=""
if command -v node >/dev/null 2>&1; then
  NODE_BIN_DIR="$(cd "$(dirname "$(command -v node)")" && pwd)"
fi

mkdir -p "$BIN_DIR" "$APPS_DIR" \
  "$ICON_ROOT/32x32/apps" \
  "$ICON_ROOT/128x128/apps" \
  "$ICON_ROOT/256x256/apps"

cat >"$DESKTOP_WRAPPER" <<EOF
#!/usr/bin/env bash
set -euo pipefail

prepend_path() {
  local dir="\$1"
  if [[ -n "\$dir" && -d "\$dir" && ":\$PATH:" != *":\$dir:"* ]]; then
    PATH="\$dir:\$PATH"
  fi
}

prepend_path "${NODE_BIN_DIR}"
prepend_path "\$HOME/.fzf/bin"
prepend_path "\$HOME/.opencode/bin"
prepend_path "\$HOME/.grok/bin"
prepend_path "\$HOME/.cargo/bin"
prepend_path "\$HOME/.local/bin"
export PATH

exec "${ELECTRON_BIN}" --class=Harbor "${REPO_ROOT}/apps/desktop/electron/main.mjs" "\$@"
EOF
chmod 755 "$DESKTOP_WRAPPER"

if [[ -x "$RELEASE_CLI" ]]; then
  if [[ ! -e "$CLI_SYMLINK" || -L "$CLI_SYMLINK" ]]; then
    ln -sfn "$RELEASE_CLI" "$CLI_SYMLINK"
  else
    echo "Note: skipped linking $CLI_SYMLINK (non-symlink file already exists)."
  fi
fi

install -m 644 "$REPO_ROOT/apps/desktop/icons/32x32.png" "$ICON_ROOT/32x32/apps/harbor.png"
install -m 644 "$REPO_ROOT/apps/desktop/icons/128x128.png" "$ICON_ROOT/128x128/apps/harbor.png"
install -m 644 "$REPO_ROOT/apps/desktop/icons/icon.png" "$ICON_ROOT/256x256/apps/harbor.png"

cat >"$DESKTOP_FILE" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Harbor
GenericName=Agent Development Environment
Comment=Agent-First ADE for TUI coding agents, multi-repo review, and remote workspaces
TryExec=$(escape_desktop_string "$DESKTOP_WRAPPER")
Exec=$(escape_desktop_exec_arg "$DESKTOP_WRAPPER") %U
Icon=harbor
Terminal=false
Categories=Development;IDE;
Keywords=agent;terminal;ade;ide;claude;codex;ssh;harbor;
StartupNotify=true
StartupWMClass=Harbor
EOF
chmod 644 "$DESKTOP_FILE"

if command -v desktop-file-validate >/dev/null 2>&1; then
  desktop-file-validate "$DESKTOP_FILE"
fi
refresh_desktop_caches

echo "Registered Harbor desktop entry:"
echo "  Desktop file: $DESKTOP_FILE"
echo "  Launcher:     $DESKTOP_WRAPPER"
if [[ -L "$CLI_SYMLINK" ]]; then
  echo "  CLI symlink:  $CLI_SYMLINK -> $(readlink -f "$CLI_SYMLINK")"
fi
echo "  Icons:        $ICON_ROOT/{32x32,128x128,256x256}/apps/harbor.png"
