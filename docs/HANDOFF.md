# Harbor — 本地接手与后续开发指南（Handoff）

本文档用于在新启动的本地会话中无缝接手 **Harbor** 仓库：包含当前完成度、一键推送 GitHub、本地运行自举方法、关键工程约定与 Phase 2 开发清单。

---

## 1. 当前进度（Phase 0 + Phase 1 已完成并验证）

| 模块 | 路径 | 已实现能力 |
| :--- | :--- | :--- |
| **共享协议 & TS 生成** | `crates/harbor-protocol/` | 25 个 Rust DTO/事件类型 + `export-ts` 二进制（`ts-rs 12` 自动输出到 `apps/web/src/generated/`）+ Binary WS 帧常量（`0x01`/`0x02`/`0x03`） |
| **核心领域引擎** | `crates/harbor-core/` | 零约束目录自动探测（0 / 单仓 / 多仓 / Bare Repo Pool Worktree，解析 `.git` 与 `commondir`）、`.harbor.toml` 可选配置解析、`WorkspaceFs` Trait + `LocalWorkspaceFs`、并发多仓 `git status --porcelain=v2` 与 `git diff`（含 untracked 合成 unified diff）、内置预设（`claude-code` / `codex` / `agy` / `shell`） |
| **常驻 Rust 后端** | `crates/harbor-daemon/` | Axum + Tokio + SQLite (`rusqlite`) + `portable-pty` 真实 POSIX PTY 托管、2 MiB 滚动回放缓冲、多客户端广播、3s 空闲状态看门狗、Bracketed Paste 注入 (`POST /api/sessions/{id}/paste`)、多路复用 Text+Binary `/ws`、运行时清单 `daemon.json` |
| **CLI 客户端** | `crates/harbor-cli/` | `harbor status`、`harbor projects ls/add/rm`、`harbor sessions ls/new/kill` |
| **四段式 Web 工作台** | `apps/web/` | React 19 + TS + Vite + Vanilla CSS 石墨/海青色设计系统；左栏项目与实时会话状态灯、主舞台 `@xterm/xterm`（WebGL + Canvas/DOM 回退）单屏/左右分屏与子仓 `cwd` 选择、可折叠预览窗（`highlight.js` 高亮 + 点击/Shift 点击行选 `To TUI` Bracketed Paste + 多仓 Unified Diff 含 Unstaged/Staged 切换）、右栏 Local/Remote 环境切换 + 实时文件树 + 多仓 Git Changes + `.harbor.toml` 命令/端口面板 |
| **Tauri v2 桌面壳** | `apps/desktop/` | 极薄 macOS / Linux 桌面壳，启动时自动探测并 detached 拉起 `harbor-daemon` |
| **架构与协议文档** | `docs/` | `docs/architecture.md`（完整产品与架构设计）、`docs/protocol.md`（HTTP/WS 协议规范）、`docs/adr/0001-daemon-ui-decoupling.md` |

### 已通过的验证
- `cargo test`：33 / 33 通过（含 `harbor-core` 真实多仓 Git / Bare Worktree 探测测试与 `harbor-protocol` 全部 `ts-rs` 导出测试）
- `cargo check --workspace`：全 5 个 crate（含 `harbor-desktop`）0 error、0 warning
- `pnpm --filter @harbor/web typecheck && pnpm --filter @harbor/web build`：0 error
- 端到端实测：已验证 `harbor-daemon` + `harbor-cli` + 真实 POSIX PTY + Binary WS 回放/resize/实时输入输出 + Bracketed Paste

---

## 2. 解压后的第一步：推送到 GitHub

仓库已内置完整的 Git 提交历史，且 `origin` 已配置为 `https://github.com/LifeGoesOn233/harbor.git`：

```bash
cd harbor
git status
git log --oneline

# 首次推送到你的 GitHub 仓库（如使用 SSH 可先改 remote URL）
# git remote set-url origin git@github.com:LifeGoesOn233/harbor.git
git push -u origin main
```

---

## 3. 本机运行与自举试用

### 环境前置要求
- **Rust**：1.88+（使用 Rust Edition 2024）
- **Node.js**：22+ 与 **pnpm**（`corepack enable` 或 `npm i -g pnpm`）
- **Linux 跑 Tauri 桌面端额外依赖**（macOS 只需 Xcode Command Line Tools）：
  `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev patchelf pkg-config libssl-dev`

### 启动方式

```bash
# 1. 安装前端依赖（pnpm-workspace.yaml 已配置 allowBuilds.esbuild）
pnpm install

# 2. 终端 1：启动常驻 Rust daemon（默认监听 127.0.0.1:4747）
cargo run -p harbor-daemon

# 3. 终端 2（方式 A）：浏览器模式开发调试（Vite 自动代理 /api 与 /ws 到 127.0.0.1:4747）
pnpm --filter @harbor/web dev
# 打开终端输出的地址（默认 http://localhost:5173）

# 3. 终端 2（方式 B）：原生 Tauri v2 桌面端
pnpm --filter @harbor/desktop tauri dev
```

也可用 `just`（见根目录 `justfile`）：
- `just typegen`：重新导出 `harbor-protocol` → `apps/web/src/generated/`
- `just check`：全栈检查（Rust test + clippy/check + Web typecheck & build）

---

## 4. 关键工程约定（续作请务必保持）

1. **跨语言类型单一数据源**：修改 `crates/harbor-protocol/src/lib.rs` 中任何结构体或枚举后，务必运行：
   ```bash
   cargo run -p harbor-protocol --bin export-ts
   ```
   切勿手改 `apps/web/src/generated/` 下的文件。
2. **禁止破坏目录零约束**：`Project` 始终直接对应磁盘根目录，兼容 0 仓、单仓、普通多仓、Bare Repo Pool Worktree，不得强迫用户改造目录结构。
3. **统一 `WorkspaceFs` 抽象**：Phase 2 接入 SFTP 时必须实现 `harbor_core::fs::WorkspaceFs`，让前端文件树和预览窗对 Local / Remote 无感复用。
4. **保持 Daemon 与 UI 解耦**：所有长期持有状态（PTY、SSH 连接池、端口转发、SQLite）全部放在 `harbor-daemon`；`apps/desktop` 保持极薄壳子。

---

## 5. Phase 2（V0.2）待实现清单

建议按以下 3 个独立子里程碑推进：

1. **零侵入 Remote（SSH + SFTP + 端口转发）**
   - 在 `crates/harbor-daemon` 引入 `russh`、`russh-sftp`、`ssh2-config`；
   - 解析 `~/.ssh/config` 并优先使用 `SSH_AUTH_SOCK`；
   - 实现 `SshWorkspaceFs: WorkspaceFs`（支持 `list_dir` / `read_file` / 远端日志 `tail` 流）；
   - 打通右侧边栏 `Environment Switcher` 切换到 Remote 后的文件树浏览、`.harbor.toml` 快捷命令在 SSH PTY 中执行、`direct-tcpip` 本地端口转发开关。
2. **Bare Repo Pool 管理（`~/ws/git-repos/*.git`）**
   - 在 SQLite 持久化 Repo Pool 根目录配置；
   - 新增 API：`GET /api/repo-pool`、`POST /api/repo-pool/clone`（`git clone --bare`）、`POST /api/repo-pool/fetch`（并发 `fetch --all --prune`）、`POST /api/projects/{id}/worktrees`（`git worktree add`）与安全 `worktree remove`；
   - 在左侧边栏增加 Repo Pool 抽屉与项目内 `+ Add Worktree from Pool` 交互。
3. **三层 TUI Agent 状态机与通知**
   - 实现 `POST /api/hooks/agent`，在 `PtyManager` 启动受管会话时自动注入 `HARBOR_SESSION_ID` 与 `HARBOR_HOOK_URL`，为 Claude Code / Codex / Agy CLI 提供 Hook 配置模板；
   - 在 PTY 输出读线程中增加 `vte` 旁路解析（捕获窗口标题、OSC 9 / 777 通知与 OSC 7501 状态协议）；
   - 接入 Tauri 桌面系统通知（Agent 进入 `waiting_approval` 或 `done` 时提醒）。
