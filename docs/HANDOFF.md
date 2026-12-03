# Harbor — 本地接手与后续开发指南（Handoff）

本文档用于在新启动的本地会话中无缝接手 **Harbor** 仓库：包含当前完成度、本地运行自举方法、关键工程约定与下一步演进重点。

---

## 1. 当前进度（`v0.2` 架构收敛 & C3 桌面视觉定型）

| 模块 | 路径 | 已实现能力 |
| :--- | :--- | :--- |
| **共享协议 & TS 生成** | `crates/harbor-protocol/` | 33 个 Rust DTO/事件类型（`PROTOCOL_VERSION = 3`）+ `export-ts` 二进制（`ts-rs 12` 自动输出到 `apps/web/src/generated/`）+ Binary WS 帧常量（`0x01`/`0x02`/`0x03`） |
| **核心领域引擎** | `crates/harbor-core/` | 零约束目录自动探测（0 / 单仓 / 多仓 / Bare Repo Pool Worktree，解析 `.git` 与 `commondir`）、`.harbor.toml` 配置解析、OpenSSH config 主机发现（支持 `HARBOR_SSH_CONFIG` 隔离）、`WorkspaceFs` Trait + `LocalWorkspaceFs`、并发多仓 `git status --porcelain=v2` 与 `git diff`（含 untracked 合成 unified diff）、内置预设（`claude-code` / `codex` / `agy` / `shell`） |
| **常驻 Rust 后端** | `crates/harbor-daemon/` | 单二进制支持 `--mode hub\|node`：Hub 维护 SQLite（`projects` / `project_locations` / `sessions` 含旧库幂等迁移）、按 `node_ref` 去重的远端 Node 客户端、POSIX PTY 托管与 2 MiB 回放（含 `in_alt_screen` 同尺寸 `SIGWINCH` 重绘与 `Stop`/`Restart`/`Resume`）、三层 Agent 状态机（L1/L2 OSC/L3 看门狗）、零侵入 SFTP 与按 `ssh_host:root_path` 去重的 `ssh -N -L` 端口转发、`GET /api/fonts` 本机 Nerd Font 发现 |
| **CLI 客户端** | `crates/harbor-cli/` | `harbor status`、`harbor projects ls/add/rm`、`harbor sessions ls/new [--node|--host|--endpoint] [--path]`、`harbor hook <working\|waiting_approval\|idle\|done>` |
| **C3 暖炭浮岛工作台** | `apps/web/` | React 19 + TS + Vite + **C3 暖炭浮岛设计系统**（见 [DESIGN.md](DESIGN.md)）：居中 `Ctrl/Cmd+K` 命令面板、`40px` Activity Rail、`24px` 底部状态栏、两层 `Project → Session` 左栏、`@xterm/xterm`（Safe WebGL 探测 + DOM 清晰降级 + 先 `fit` 后订阅防 DSR 回声 + 支持自定义 `Maple Mono NF CN` 与缩放）、Session 绑定的预览与右栏探索器（支持 `stopped` 会话继续浏览文件/Diff） |
| **无边框 Electron 桌面壳** | `apps/desktop/` | 极薄 Linux/macOS Electron 壳（Linux/Win `frame: false` 自绘控制键，macOS `hiddenInset`），自动 detached 拉起 `harbor-daemon`、`webFrame` 原生缩放 IPC、系统通知点击聚焦指定 Session |
| **测试与视觉验证** | `tests/` | Playwright 全套（Web / Docker Fake SSH / Docker Fake Node / Electron / 可选 `real-agents` GLM 验收）+ `pnpm capture:ui` 8 态 PNG 画廊 |
| **架构与设计文档** | `docs/` | [architecture.md](architecture.md)、[DESIGN.md](DESIGN.md)、[protocol.md](protocol.md)、[roadmap.md](roadmap.md)、[ADR 0001](adr/0001-daemon-ui-decoupling.md)、[ADR 0002](adr/0002-electron-desktop-shell.md)、[ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md) |

---

## 2. 本机运行与自举试用

### 环境前置要求
- **Rust**：1.88+（使用 Rust Edition 2024）
- **Node.js**：22+ 与 **pnpm**

### 启动方式

```bash
# 1. 安装前端依赖
pnpm install

# 2. 终端 1：启动常驻 Rust daemon（默认 Hub 模式监听 127.0.0.1:4747）
cargo run -p harbor-daemon
# 远端 worker 节点模式：
cargo run -p harbor-daemon -- --mode node --host 0.0.0.0 --port 4748

# 3. 终端 2（方式 A）：浏览器模式开发调试
pnpm --filter @harbor/web dev

# 3. 终端 2（方式 B）：原生 Electron 桌面端（先确保 pnpm build:web 已更新或走 dev 模式）
pnpm --filter @harbor/desktop dev
```

常用 `just` 命令（见根目录 [justfile](../justfile)）：
- `just typegen`：重新导出 `harbor-protocol` → `apps/web/src/generated/`
- `just check`：全栈检查（`cargo test` + `clippy` + `typegen` + Web `typecheck`/`build` + Electron 语法检查）
- `pnpm test:e2e:all`：运行 Web + Docker Fake SSH + Docker Fake Node + Electron 全套 E2E
- `pnpm capture:ui`：导出 8 张视觉回归截图至 `artifacts/ui-snapshots/`

---

## 3. 关键工程与设计红线（续作请务必保持）

1. **状态与目录原则**：`Hub` SQLite 持有唯一控制面真相（`Project → Session` 两层模型，不引入冗余 `Workspace` / `Host` 层）；`Session` 直接绑定 `<NodeRef, root_path>`，Explorer 与 Preview 永远跟随当前焦点 `Session`。
2. **跨语言类型单一数据源**：修改 `crates/harbor-protocol/src/lib.rs` 后务必运行 `cargo run -p harbor-protocol --bin export-ts`，禁止手改 `apps/web/src/generated/`。
3. **视觉与桌面渲染基线（[DESIGN.md](DESIGN.md) / [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)）**：
   - 保持 C3 暖炭浮岛 Token 与同心圆角体系，不退回多框套娃与全大写机械标题；
   - Linux 96 DPI 保持次像素锐度（`-webkit-font-smoothing: antialiased` 仅限 `@media (min-resolution: 192dpi)`）；
   - 保留 Electron 无边框一体化顶栏、`fit-before-subscribe`、DSR 回放隔离与 Safe WebGL/DOM 降级机制。
4. **验证底线**：修改前后端后均需确保 `cargo test && cargo clippy --workspace --all-targets -- -D warnings`、`pnpm check:web && pnpm build:web` 及 `pnpm test:e2e:all` 通过。

---

## 4. 下一步重点方向（详见 [roadmap.md](roadmap.md)）

1. **Phase 1.1–1.4 体验深化**：Electron 原生目录选择弹窗、Session 终端内搜索（`Cmd/Ctrl+F`）与轻量 Git Worktree 派生、L1 Hook 一键配置向导、终端路径点击跳 Preview、CodeMirror 6 编辑器替换与 Diff 行级批注回传。
2. **Phase 2 零侵入 Agent 互联中枢**：`harbor msg send` / `harbor mcp` 消息信箱、父子会话任务派发（`harbor spawn --role ...`）与调度总览面板。
