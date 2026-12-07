# Harbor — 本地接手与后续开发指南（Handoff）

本文档用于在新启动的本地会话中无缝接手 **Harbor** 仓库：包含当前完成度、本地运行自举方法、关键工程约定与下一步演进重点。

---

## 1. 当前进度（`v0.2.0` · Phase 1 & 1.5 收官里程碑）

| 模块 | 路径 | 已实现能力 |
| :--- | :--- | :--- |
| **共享协议 & TS 生成** | `crates/harbor-protocol/` | Rust DTO/事件类型（`PROTOCOL_VERSION = 3`，含 Git 结构化 Diff / 行变更、项目与会话归档、跨仓 Quick Open/搜索、`fs/write`、`fs/paste-image`、`ssh/hosts` 等）+ `export-ts` 二进制（`ts-rs 12` 自动输出到 `apps/web/src/generated/`）+ Binary WS 帧常量（`0x01`/`0x02`/`0x03`） |
| **核心领域引擎** | `crates/harbor-core/` | 零约束目录自动探测（0 / 单仓 / 多仓 / Bare Repo Pool Worktree）、`.harbor.toml` 配置解析、OpenSSH config 主机解析与保存（`HARBOR_SSH_CONFIG` 隔离）、`WorkspaceFs` Trait、`rg`/Rust 工作区搜索、并发多仓 `git status` / `git diff` / Stage / Unstage / Discard / Commit / Branch / Sync / Log、内置预设（`claude-code` / `codex` / `agy` / `shell`） |
| **常驻 Rust 后端** | `crates/harbor-daemon/` | 单二进制支持 `--mode hub\|node`：Hub 维护 SQLite（`projects` / `project_locations` / `sessions` 含归档迁移）、按 `node_ref` 去重的远端 Node 客户端（含文件编辑/搜索/结构化 Diff 代理）、POSIX PTY 托管与 2 MiB 回放（含 `in_alt_screen` 重绘、远端 `OSC` 自动重命名、`Stop`/`Restart`/`Resume`）、三层 Agent 状态机、零侵入 SFTP 与端口转发、`GET /api/fonts` 本机 Nerd Font 发现 |
| **CLI 客户端** | `crates/harbor-cli/` | `harbor status`、`harbor projects ls/add/rm`、`harbor sessions ls/new [--node|--host|--endpoint] [--path]`、`harbor hook <working\|waiting_approval\|idle\|done>` |
| **C3 暖炭浮岛统一工作台** | `apps/web/` | React 19 + TS + Vite（`manualChunks` 拆包）+ **C3 暖炭浮岛**：按项目隔离的统一多 Tab/四向拖拽分屏工作台（Portal 保活 + 关闭 Tab 不毁 Session + 类 VS Code 单击预览/双击常驻）、顶栏合并 Preview 操作栏（`To TUI` / `Edit` / `Annotate`）、CodeMirror 6 编辑与 `@codemirror/merge` 结构化 Diff（含 Git gutter 标注）、`Files / Git / TODO` 右栏与状态栏 `Commands` 弹出层、Linux/Windows：`Ctrl+Shift+K` / `Ctrl+Shift+O` / `Ctrl+Shift+P`；macOS：`Cmd+K` / `Cmd+P` / `Cmd+Shift+P` |
| **无边框 Electron 桌面壳** | `apps/desktop/` | 极薄 Linux/macOS Electron 壳（Linux/Win `frame: false` 自绘控制键，macOS `hiddenInset`），自动 detached 拉起 `harbor-daemon`、原生目录选择弹窗、`webFrame` 原生缩放 IPC、系统通知点击聚焦、Linux `.desktop` 安装脚本（`scripts/install-desktop-linux.sh`） |
| **测试与视觉验证** | `tests/` & `docker/` | Playwright 全套（Web / Docker Fake SSH / Docker Fake Node / Electron / 可选 `real-agents` GLM 验收）、`docker/dev-remote/` 常驻远程测试容器、以及 `pnpm capture:ui` 8 态 PNG 画廊 |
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

## 4. 下一步从哪里开始

先按 [v0.2.x 实施清单](../TODO.md) 收口，而不是直接开工 Phase 2。优先处理投递失败却清空批注、选区目标、右键菜单和终端残余拖选；本地 Quick Open 的真实 MP4 播放与跳转已通过；远端播放仍待验收。复现和重跑方法见[行为基线](e2e-baseline.md)。

独立 `.mp4` 文件要可预览，Markdown 不需要内嵌视频。所有本轮修复与需求完成后，最后对全项目做架构评估与治理；可精简、重构、换栈或重写，不以保留当前实现为前提。完成迁移、清理和回归验收后，再进入 [Phase 2](roadmap.md)：任务草稿与人工交接、Hook 与精确 Resume、Daemon 调度与隔离工作区。已有 CodeMirror 高亮、Git gutter 和基础编辑不重复立项。
