# Harbor Dev Remote Container (`sshd` + `harbor-daemon --mode node`)

A persistent local loopback container providing:
- OpenSSH (`127.0.0.1:2222`, user `harbor`, password `harbor` or pubkey via `HARBOR_DEV_PUBKEY`)
- Harbor Node daemon (`http://127.0.0.1:4748`, mounted from `../../target/release/harbor-daemon`)
- Host-mounted `claude`, `codex`, and `agy` CLI binaries (`/opt/host-bin/*` -> `/usr/local/bin/*`)
- Auto-configured **Claude Code** and **Codex CLI** backed by Zhipu GLM when `GLM_API_KEY` is provided in gitignored `docker/dev-remote/.env`
- Sample multi-repo bare-worktree workspace at `/home/harbor/workspace` (`repo-api`, `repo-web`)
- Sample HTTP service on `127.0.0.1:8080` and rolling `/home/harbor/workspace/app.log`

> Note on `agy`: Antigravity CLI uses Google Account OAuth or native Gemini API protocol (`GEMINI_API_KEY` + `modelProvider = "gemini"`), so unlike Claude Code / Codex CLI it does not speak Zhipu GLM's Anthropic/OpenAI protocol natively unless bridged through a Gemini-protocol gateway (`AGY_CUSTOM_MODEL_URL`).

## Quickstart

```bash
# 1. Ensure release harbor-daemon is built
cargo build --release -p harbor-daemon

# 2. Copy and customize local .env (gitignored; fill GLM_API_KEY & host CLI binary paths)
cp docker/dev-remote/.env.example docker/dev-remote/.env

# 3. Start container
just dev-remote-up

# 4. Connect in Harbor:
#    - Remote SSH: paste `ssh -p 2222 harbor@127.0.0.1` and remote path `/home/harbor/workspace`
#      (click "Save to ~/.ssh/config" if desired)
#    - Harbor Node: endpoint `http://127.0.0.1:4748` and path `/home/harbor/workspace`
#      (loopback-only container defaults to HARBOR_NODE_ALLOW_UNAUTHENTICATED=true;
#       set HARBOR_NODE_AUTH_TOKEN in .env + HARBOR_NODE_AUTH_TOKENS on Hub to test Bearer auth)
```
