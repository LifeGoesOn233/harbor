# Harbor — 本地接手与后续开发指南（Handoff）

本文档用于在新启动的本地会话中无缝接手 **Harbor** 仓库：包含当前完成度、本地运行自举方法、关键工程约定与下一步演进重点。

---

## 1. 当前进度（`v0.2.1` · Phase 2 前期架构重构 Waves 0–5 收官）

| 模块 | 路径 | 已实现能力 |
| :--- | :--- | :--- |
| **共享协议 & TS 生成** | `crates/harbor-protocol/` | Rust DTO/事件类型（`PROTOCOL_VERSION = 4`，强制 `facts` 与 `capabilities`、解耦 `forward_ssh_host`、`TurnTransition`、`PtySync`/`ResyncRequired`/`PtyInputError`、`/api/sessions/{id}/tail`、移除 `/api/fonts`）+ `export-ts` 二进制（`ts-rs 12` 自动输出到 `apps/web/src/generated/`）+ Binary WS 帧常量（`0x01`/`0x02`/`0x03`） |
| **核心领域引擎** | `crates/harbor-core/` | 零约束目录自动探测、`.harbor.toml` 配置解析、OpenSSH config 解析与保存、`WorkspaceFs` Trait + `SafePath` 根目录句柄安全读写、`rg`/Rust 工作区搜索、并发多仓 Git 全生命周期 |
| **常驻 Rust 后端** | `crates/harbor-daemon/` | 单二进制 `--mode hub\|node` 共享 `NodeCore` 执行层：Hub 维护 Dedicated SQLite Worker（WAL + 外键重建迁移）、SSH 自动探测/上传/stdio Bearer Token 引导 `harbor-node` 与 `ssh -N -L` 隧道恢复、每 endpoint Node 凭据隔离、`--idle-shutdown-secs` / `/node/shutdown`、2 MiB + `vte` alt-screen 状态机、`Stop`/`Restart`/`Resume`、三层 Agent 状态与 `TurnTransition` 流 |
| **CLI 客户端** | `crates/harbor-cli/` | `harbor status`、`harbor projects ls/add/rm`、`harbor sessions ls/new/tail/paste/stop/restart/rm`、`harbor hook <state> --generation ...` |
| **C3 暖炭浮岛统一工作台** | `apps/web/` | React 19 + TS + Vite + **6 Zustand Stores**（`hubStore` / `workbenchStore` / `previewStore` / `draftStore` / `overlayStore` / `appearanceStore`）+ `workspaceEpoch`/`generation` 异步隔离 + CSS `@layer` 分层；`PreviewStage`/CodeMirror/`highlight.js/lib/core`/弹窗/WebGL 全部按需加载（首屏 JS `< 1.1 MB`）；拆分的 `WorkbenchStage`/`TerminalPane`/`PreviewStage`/`LeftSidebar`/`RightSidebar` 与前端本机字体探测 |
| **无边框 Electron 桌面壳** | `apps/desktop/` | 极薄 Linux/macOS Electron 壳，区分开发（debug 优先）与分发 Daemon 查找顺序、强制校验 `mode === "hub"` 与 `protocol_version === 4`、安全帧权限策略、`scripts/install-desktop-linux.sh`（转义空格路径与 `StartupWMClass=Harbor`） |
| **测试、CI 与发布** | `tests/` & `.github/` | 独立进程隔离的 `*-workbench.spec.ts` + `daemon-profiles` + `ime-right-edge` + `electron` + `node` + `remote`（5 套全量 CI 覆盖）；`scripts/check-versions.mjs`、`scripts/check-web-bundle.mjs` 与静态 Linux `musl` Node 发布（`scripts/package-node-musl.sh`） |
| **架构与设计文档** | `docs/` | [architecture.md](architecture.md)、[DESIGN.md](DESIGN.md)、[protocol.md](protocol.md)、[roadmap.md](roadmap.md)、[ADR 0001](adr/0001-daemon-ui-decoupling.md) – [ADR 0005](adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md) |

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

Phase 2 前期架构重构（Waves 0–5）与[行为基线](e2e-baseline.md) 收口已完成，现可按 [roadmap.md](roadmap.md) 与 [TODO](../TODO.md) 直接推进 **Phase 2（v0.3）**：注意力分配（States 联系人视角与跨项目待处理列表）、后台 Session 只读快速预览、Git Diff 查找与修改块导航、跨文件任务草稿与批注合集、轻量 Hook / `agent_session_id` 动态追踪精确 Resume，以及 Daemon 调度总线 / `harbor spawn` / `harbor mcp` 与 Git Worktree 派生。已有 `NodeCore`、Zustand Store、CodeMirror 6 与 `TurnTransition` 基础设施不再重复立项。
