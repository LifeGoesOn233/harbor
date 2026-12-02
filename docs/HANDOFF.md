# Harbor — 本地接手与后续开发指南（Handoff）

本文档用于在新启动的本地会话中无缝接手 **Harbor** 仓库：包含当前完成度、一键推送 GitHub、本地运行自举方法、关键工程约定与 Phase 2 开发清单。

---

## 1. 当前进度（v0.1.0 MVP 已完成并验证）

| 模块 | 路径 | 已实现能力 |
| :--- | :--- | :--- |
| **共享协议 & TS 生成** | `crates/harbor-protocol/` | 28 个 Rust DTO/事件类型 + `export-ts` 二进制（`ts-rs 12` 自动输出到 `apps/web/src/generated/`）+ Binary WS 帧常量（`0x01`/`0x02`/`0x03`） |
| **核心领域引擎** | `crates/harbor-core/` | 零约束目录自动探测（0 / 单仓 / 多仓 / Bare Repo Pool Worktree，解析 `.git` 与 `commondir`）、`.harbor.toml` 可选配置解析、OpenSSH config 主机发现（支持 `HARBOR_SSH_CONFIG` 隔离）、`WorkspaceFs` Trait + `LocalWorkspaceFs`、并发多仓 `git status --porcelain=v2` 与 `git diff`（含 untracked 合成 unified diff）、内置预设（`claude-code` / `codex` / `agy` / `shell`） |
| **常驻 Rust 后端** | `crates/harbor-daemon/` | Axum + Tokio + SQLite (`rusqlite`) + `portable-pty` 真实 POSIX PTY 托管、2 MiB 滚动回放缓冲、4 ms 输出合并、三层 Agent 状态机（L1 `/api/hooks/agent` + L2 `vte` OSC 7501/9/777 旁路解析 + L3 3s 空闲看门狗）、零侵入 `SshWorkspaceFs`（`russh-sftp` over `ssh -T -s sftp` + `ControlMaster`）与独立可控的 `ssh -N -L` 端口转发管理、退出时统一清理 PTY 与 SSH 隧道 |
| **CLI 客户端** | `crates/harbor-cli/` | `harbor status`、`harbor projects ls/add/rm`、`harbor sessions ls/new/kill`、`harbor hook <working\|waiting_approval\|idle\|done>` |
| **四段式 Web 工作台** | `apps/web/` | React 19 + TS + Vite + Vanilla CSS 石墨/海青色设计系统；左栏项目与五态状态灯、主舞台 `@xterm/xterm`（WebGL LRU 上下文池 + Keep-Alive 切换保活 + 单屏/左右分屏与子仓 `cwd` 选择）、可折叠预览窗（`highlight.js` 高亮 + 点击/Shift 点击行选 `To TUI` Bracketed Paste + 多仓 Unified Diff 含 Unstaged/Staged 切换）、右栏 Local/Remote SFTP 环境切换 + 实时文件树 + 多仓 Git Changes + `.harbor.toml` 命令/端口转发开关 |
| **Electron 桌面壳** | `apps/desktop/` | 极薄 macOS / Linux Electron 壳，启动时自动探测并 detached 拉起 `harbor-daemon`，支持原生桌面通知与点击聚焦回指定会话 |
| **测试与视觉验证** | `tests/` | Playwright E2E 全套（Web / Docker Fake SSH / Electron）+ `pnpm capture:ui` 全状态 PNG 截图画廊 |
| **架构与协议文档** | `docs/` | `docs/architecture.md`、`docs/protocol.md`、`docs/adr/0001-daemon-ui-decoupling.md`、`docs/adr/0002-electron-desktop-shell.md` |

### 已通过的验证
- `cargo test`：46 / 46 通过（含 `harbor-core` 多仓/Worktree/UTF-8 截断/SSH config 解析、`harbor-daemon` OSC/SSH 构造、`harbor-protocol` 全部 `ts-rs` 导出）
- `cargo clippy --workspace --all-targets -- -D warnings`：全 workspace 0 warning
- `pnpm test:e2e:all`（Web + Docker Fake SSH + Electron）：全部通过
- `pnpm capture:ui`：导出全状态 PNG + `index.html` 画廊

---

## 2. 仓库远程与 Release

仓库已推送至 `git@github.com:LifeGoesOn233/harbor.git`（可通过 `git tag -a vX.Y.Z && git push origin --follow-tags` 触发 `.github/workflows/release.yml` 自动打包 Linux/macOS Release）。

---

## 3. 本机运行与自举试用

### 环境前置要求
- **Rust**：1.88+（使用 Rust Edition 2024）
- **Node.js**：22+ 与 **pnpm**（`corepack enable` 或 `npm i -g pnpm`）

### 启动方式

```bash
# 1. 安装前端依赖（pnpm-workspace.yaml 已配置 allowBuilds.esbuild）
pnpm install

# 2. 终端 1：启动常驻 Rust daemon（默认监听 127.0.0.1:4747）
cargo run -p harbor-daemon

# 3. 终端 2（方式 A）：浏览器模式开发调试（Vite 自动代理 /api 与 /ws 到 127.0.0.1:4747）
pnpm --filter @harbor/web dev
# 打开终端输出的地址（默认 http://localhost:5173）

# 3. 终端 2（方式 B）：原生 Electron 桌面端
pnpm --filter @harbor/desktop dev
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
3. **统一 `WorkspaceFs` 抽象**：Local FS 与 Remote SFTP 统一实现 `harbor_core::fs::WorkspaceFs`，保证前端文件树和预览窗对 Local / Remote 无感复用。
4. **保持 Daemon 与 UI 解耦**：所有长期持有状态（PTY、SSH 连接池、端口转发、SQLite）全部放在 `harbor-daemon`；`apps/desktop` 保持极薄壳子。

---

## 5. 下一阶段（V0.2）重点方向

1. **前端视觉重构与性能优化**（结合 `.agents/skills/` 与 `pnpm capture:ui`）：
   - 升级编辑器/Diff 预览组件（CodeMirror 6 / `@pierre/diffs` 行级 Diff 批注）与终端/滚动虚拟化；
   - 按需裁剪 `highlight.js` 语言包并拆分前端组件与 chunk。
2. **Bare Repo Pool 管理（`~/ws/git-repos/*.git`）**：
   - 在 SQLite 持久化 Repo Pool 根目录配置；
   - 新增 API：`GET /api/repo-pool`、`POST /api/repo-pool/clone`（`git clone --bare`）、`POST /api/repo-pool/fetch`（并发 `fetch --all --prune`）、`POST /api/projects/{id}/worktrees`（`git worktree add`）与安全 `worktree remove`；
   - 在左侧边栏增加 Repo Pool 抽屉与项目内 `+ Add Worktree from Pool` 交互。
