#!/usr/bin/env bash
set -euo pipefail

HARBOR_HOME="/home/harbor"
WORKSPACE="${HARBOR_HOME}/workspace"
SSH_DIR="${HARBOR_HOME}/.ssh"
BARE_ROOT="${HARBOR_HOME}/git-repos"

mkdir -p "${SSH_DIR}" "${WORKSPACE}" "${BARE_ROOT}"

# Seed authorized_keys from HARBOR_DEV_PUBKEY or mounted key file(s)
touch "${SSH_DIR}/authorized_keys"
if [[ -n "${HARBOR_DEV_PUBKEY:-}" ]]; then
  echo "${HARBOR_DEV_PUBKEY}" > "${SSH_DIR}/authorized_keys"
elif [[ -f /tmp/host_authorized_key.pub ]]; then
  cat /tmp/host_authorized_key.pub > "${SSH_DIR}/authorized_keys"
fi
chmod 700 "${SSH_DIR}"
chmod 600 "${SSH_DIR}/authorized_keys"

# Link mounted host Agent CLI binaries when present & executable
for cli in claude codex agy; do
  if [[ -f "/opt/host-bin/${cli}" && -x "/opt/host-bin/${cli}" ]]; then
    ln -sf "/opt/host-bin/${cli}" "/usr/local/bin/${cli}"
  else
    rm -f "/usr/local/bin/${cli}"
  fi
done

# Configure Claude Code, Codex CLI (Zhipu GLM) and Agy CLI defaults inside container
python3 - <<'PY'
import json
import os
import pathlib

home = pathlib.Path("/home/harbor")
workspace = "/home/harbor/workspace"
glm_key = os.environ.get("GLM_API_KEY", "").strip()
glm_anthropic_url = os.environ.get("GLM_ANTHROPIC_BASE_URL", "https://open.bigmodel.cn/api/anthropic").strip()
glm_codex_url = os.environ.get("GLM_CODEX_BASE_URL", "https://open.bigmodel.cn/api/v1").strip()
glm_model = os.environ.get("GLM_MODEL", "glm-5.3-flash").strip() or "glm-5.3-flash"
glm_opus_model = os.environ.get("GLM_OPUS_MODEL", "glm-5.3").strip() or "glm-5.3"
gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
agy_custom_url = os.environ.get("AGY_CUSTOM_MODEL_URL", "").strip()

def write_json(path: pathlib.Path, data: dict, mode: int = 0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.chmod(path, mode)

if glm_key:
    # 1. Claude Code -> Zhipu GLM Anthropic endpoint
    claude_dir = home / ".claude"
    claude_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(claude_dir, 0o700)
    write_json(
        claude_dir / "settings.json",
        {
            "env": {
                "ANTHROPIC_AUTH_TOKEN": glm_key,
                "ANTHROPIC_BASE_URL": glm_anthropic_url,
                "ANTHROPIC_MODEL": glm_model,
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": glm_model,
                "ANTHROPIC_DEFAULT_SONNET_MODEL": glm_model,
                "ANTHROPIC_DEFAULT_OPUS_MODEL": glm_model,
                "ANTHROPIC_DEFAULT_FABLE_MODEL": glm_opus_model,
                "CLAUDE_CODE_SUBAGENT_MODEL": glm_model,
                "CLAUDE_CODE_DISABLE_1M_CONTEXT": "1",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            },
            "permissions": {"defaultMode": "bypassPermissions"},
            "skipDangerousModePermissionPrompt": True,
        },
        mode=0o600,
    )

    claude_state_path = home / ".claude.json"
    try:
        claude_state = json.loads(claude_state_path.read_text(encoding="utf-8")) if claude_state_path.exists() else {}
        if not isinstance(claude_state, dict):
            claude_state = {}
    except Exception:
        claude_state = {}
    claude_state["hasCompletedOnboarding"] = True
    claude_state["theme"] = "dark"
    projects = claude_state.get("projects")
    if not isinstance(projects, dict):
        projects = {}
    ws_cfg = projects.get(workspace) if isinstance(projects.get(workspace), dict) else {}
    ws_cfg["hasTrustDialogAccepted"] = True
    projects[workspace] = ws_cfg
    claude_state["projects"] = projects
    write_json(claude_state_path, claude_state, mode=0o600)

    # 2. Codex CLI -> Zhipu GLM OpenAI Responses API
    codex_dir = home / ".codex"
    codex_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(codex_dir, 0o700)

    def codex_model_entry(slug: str, priority: int) -> dict:
        return {
            "additional_speed_tiers": [],
            "availability_nux": None,
            "base_instructions": (
                "You are Codex, a coding agent. You and the user share the same workspace "
                "and collaborate to achieve the user's goals."
            ),
            "context_window": 1000000,
            "default_reasoning_level": "high",
            "default_reasoning_summary": "none",
            "description": slug,
            "display_name": slug,
            "effective_context_window_percent": 95,
            "experimental_supported_tools": [],
            "input_modalities": ["text", "image"],
            "max_context_window": 1000000,
            "priority": priority,
            "service_tiers": [],
            "shell_type": "shell_command",
            "slug": slug,
            "support_verbosity": False,
            "supported_in_api": True,
            "supported_reasoning_levels": [
                {"effort": "low", "description": "Fast responses with lighter reasoning"},
                {"effort": "high", "description": "Greater reasoning depth for complex problems"},
                {"effort": "max", "description": "Maximum reasoning depth for the hardest problems"},
            ],
            "supports_image_detail_original": False,
            "supports_parallel_tool_calls": False,
            "supports_reasoning_summaries": True,
            "supports_search_tool": False,
            "truncation_policy": {"limit": 10000, "mode": "bytes"},
            "upgrade": None,
            "visibility": "list",
        }

    catalog = {"models": [codex_model_entry(glm_model, 1000)]}
    if glm_opus_model != glm_model:
        catalog["models"].append(codex_model_entry(glm_opus_model, 1001))
    write_json(codex_dir / "model-catalog.json", catalog, mode=0o644)

    config_toml = f'''model_provider = "custom"
model = "{glm_model}"
model_context_window = 1000000
model_auto_compact_token_limit = 900000
model_reasoning_effort = "high"
disable_response_storage = true
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "danger-full-access"
model_catalog_json = "/home/harbor/.codex/model-catalog.json"
web_search = "disabled"

[model_providers.custom]
name = "zhipu_glm"
base_url = "{glm_codex_url}"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "{glm_key}"

[projects."{workspace}"]
trust_level = "trusted"
'''
    cfg_path = codex_dir / "config.toml"
    cfg_path.write_text(config_toml, encoding="utf-8")
    os.chmod(cfg_path, 0o600)

    write_json(codex_dir / "auth.json", {"OPENAI_API_KEY": glm_key}, mode=0o600)

# 3. Agy CLI baseline config & optional Gemini API key
agy_settings_path = home / ".gemini" / "antigravity-cli" / "settings.json"
agy_settings = {
    "agentMode": "accept-edits",
    "toolPermission": "always-proceed",
    "trustedWorkspaces": [workspace],
}
if gemini_key:
    agy_settings["modelProvider"] = "gemini"
    if agy_custom_url:
        agy_settings["customModelsConfig"] = {
            "customModels": [
                {
                    "modelName": f"gemini-api://{agy_custom_url}/models/{glm_model}",
                    "label": f"{glm_model} (Custom)",
                }
            ]
        }
write_json(agy_settings_path, agy_settings, mode=0o600)

# Optional shared shell env for interactive sessions & harbor-daemon node PTYs
env_path = home / ".harbor-dev-env"
env_lines = [
    "export LANG=C.UTF-8",
    "export LC_ALL=C.UTF-8",
]
if gemini_key:
    escaped = gemini_key.replace("'", "'\"'\"'")
    env_lines.append(f"export GEMINI_API_KEY='{escaped}'")
env_path.write_text("\n".join(env_lines) + "\n", encoding="utf-8")
os.chmod(env_path, 0o600)

bashrc = home / ".bashrc"
source_line = '[ -f "$HOME/.harbor-dev-env" ] && . "$HOME/.harbor-dev-env"'
existing_rc = bashrc.read_text(encoding="utf-8") if bashrc.exists() else ""
if source_line not in existing_rc:
    bashrc.write_text(existing_rc + ("\n" if existing_rc and not existing_rc.endswith("\n") else "") + source_line + "\n", encoding="utf-8")
PY

# Initialize multi-repo bare-worktree sample project on first boot
if [[ ! -f "${WORKSPACE}/.harbor.toml" ]]; then
  git config --global user.email "harbor@dev.local"
  git config --global user.name "Harbor Dev"
  git config --global --add safe.directory '*'

  for repo in repo-api repo-web; do
    bare="${BARE_ROOT}/${repo}.git"
    seed="/tmp/seed-${repo}"
    git init --bare -b main "${bare}"
    git clone "${bare}" "${seed}"
    cd "${seed}"
    git config user.email "harbor@dev.local"
    git config user.name "Harbor Dev"
    if [[ "${repo}" == "repo-api" ]]; then
      echo 'print("Harbor Remote API Ready")' > server.py
      echo "# repo-api" > README.md
    else
      echo 'export const title = "Harbor Remote Web";' > app.ts
      echo "# repo-web" > README.md
    fi
    git add .
    git commit -m "init ${repo}"
    git push -u origin main
    git -C "${bare}" worktree add "${WORKSPACE}/${repo}" -b "feat/remote-dev" main
    rm -rf "${seed}"
  done

  # Leave one tracked change in repo-api for instant Git multi-repo testing
  echo '# pending remote edit' >> "${WORKSPACE}/repo-api/README.md"

  cat > "${WORKSPACE}/README.md" <<'EOF'
# Harbor Dev Remote Container

Multi-repo bare-worktree workspace mounted for testing **L1 SSH + SFTP + Forwards** and **L2 Harbor Node**.

- `repo-api` (worktree on `feat/remote-dev`)
- `repo-web` (worktree on `feat/remote-dev`)
- Sample HTTP service on `127.0.0.1:8080`
- Rolling log file at `/home/harbor/workspace/app.log`
EOF

  cat > "${WORKSPACE}/.harbor.toml" <<'EOF'
name = "dev-remote"

[[commands]]
name = "Check Repos"
cmd = "git -C repo-api status -sb && git -C repo-web status -sb"
EOF
fi

chown -R harbor:harbor "${HARBOR_HOME}"

# Start rolling app.log generator
su -s /bin/bash harbor -c "nohup bash -c 'while true; do date +\"[%H:%M:%S] heartbeat ok\" >> ${WORKSPACE}/app.log; sleep 3; done' >/dev/null 2>&1 &"

# Start sample HTTP server on :8080 for SSH Port Forward testing
su -s /bin/bash harbor -c "nohup python3 -c '
import http.server, json
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header(\"Content-Type\", \"application/json\")
        self.end_headers()
        self.wfile.write(json.dumps({\"status\":\"ok\",\"service\":\"harbor-dev-remote\",\"port\":8080}).encode())
    def log_message(self, *args): pass
http.server.HTTPServer((\"127.0.0.1\", 8080), H).serve_forever()
' >/dev/null 2>&1 &"

# Start harbor-daemon --mode node on :4748 when Linux binary is mounted
if [[ -x /usr/local/bin/harbor-daemon ]]; then
  install -d -m 0700 -o harbor -g harbor /tmp/harbor-node-data
  NODE_ARGS="--mode node --host 0.0.0.0 --port 4748 --data-dir /tmp/harbor-node-data"
  if [[ -n "${HARBOR_NODE_AUTH_TOKEN:-}" ]]; then
    install -m 0600 -o harbor -g harbor /dev/null /tmp/harbor-node-data/auth.token
    printf '%s' "${HARBOR_NODE_AUTH_TOKEN}" > /tmp/harbor-node-data/auth.token
    NODE_ARGS="${NODE_ARGS} --auth-token-file /tmp/harbor-node-data/auth.token"
  elif [[ "${HARBOR_NODE_ALLOW_UNAUTHENTICATED:-true}" != "false" && "${HARBOR_NODE_ALLOW_UNAUTHENTICATED:-true}" != "0" ]]; then
    # Default to unauthenticated inside this loopback-only (127.0.0.1:4748) dev container unless disabled.
    NODE_ARGS="${NODE_ARGS} --allow-unauthenticated"
  fi
  su -s /bin/bash harbor -c "[ -f ~/.harbor-dev-env ] && . ~/.harbor-dev-env; nohup /usr/local/bin/harbor-daemon ${NODE_ARGS} >/tmp/harbor-node.log 2>&1 &"
else
  echo "[dev-remote] /usr/local/bin/harbor-daemon not mounted; sshd-only mode active."
fi

ssh-keygen -A
exec /usr/sbin/sshd -D -e
