# Harbor 待办与优化清单（TODO）

> 说明：所有涉及接入/修改外部 Agent CLI Hook、追踪内部会话 ID 与自动 Resume 的能力均归入 **Phase 2**；当前在进入 Phase 2 之前，先基于 `bc71346` 全仓复核结果完成 **Gate 4 安全加固、架构边界收口与核心缺陷根治**。

---

## 当前优先：Gate 4 全仓复核修复与架构收口（Phase 2 准入前）

> 执行顺序：**安全与 CI 防线前置止血（阶段一）→ 后端与前端架构优雅收口、成组根治结构性缺陷（阶段二、三）→ 零散收尾、死代码/CSS 清理、文档同步与真机/CI 签收（阶段四）**。架构收口以简洁、边界清晰为目标，不做临时最小补丁。

### 阶段一 · 安全边界与 CI / 发布防线（前置止血）

- [x] **SSH 目标严格解析与参数隔离（P0）**
  - 移除 [ssh_config.rs](crates/harbor-core/src/ssh_config.rs) 中 `ssh_target_cli_args` 的 `looks_plain` 捷径与 `Err(_)` 原样回退，对所有 `ssh` / `scp` 目标强制走严格解析并在目标前固定插入 `--`；
  - 收紧 [routes/mod.rs](crates/harbor-daemon/src/routes/mod.rs) 的默认 permissive CORS / Origin 策略，阻断恶意网页或 `.harbor.toml` 借 `-oProxyCommand=...` 触发 Hub 本机 RCE。
- [x] **工作区 `SafePath` 符号链接越界与 `.git` 读写隔离（P0）**
  - [path.rs](crates/harbor-core/src/path.rs) 的 `write_safe_file` 与 `open_safe_file` 均在规范化（canonicalize）后的根内真实路径上执行 `.git` 访问禁令，并以根目录句柄/`O_NOFOLLOW` 约束最终打开目标，堵住仓内软链指向 `.git/hooks/` 或 `.git/config` 的绕过；
  - 修复 [git/diff.rs](crates/harbor-core/src/git/diff.rs) 中 `get_repo_diff` 将干净已跟踪文件或 `.git/config` 误判为未跟踪并伪造 `new file mode 100644` diff 的问题。
- [x] **Mermaid 沙箱 CSP 收紧与 Electron 子 Frame 导航守卫（P0）**
  - 收紧 [vitePlugins.ts](apps/web/vitePlugins.ts) 中 `sequence-renderer` 的 `script-src`，移除 `http: https:` 外链脚本放行；
  - 为 [main.mjs](apps/desktop/electron/main.mjs) 补齐 `will-frame-navigate` 拦截（覆盖 [MediaPreview.tsx](apps/web/src/components/preview/MediaPreview.tsx) 非沙箱 PDF `<iframe>`）与 `setWindowOpenHandler` 来源/用户手势校验。
- [x] **修复 CI Docker glibc 错配与 Release 冒烟漏洞（P0）**
  - 对齐 [fake-node/Dockerfile](tests/fixtures/fake-node/Dockerfile)、[fake-ssh/Dockerfile](tests/fixtures/fake-ssh/Dockerfile) 与 [.github/workflows/ci.yml](.github/workflows/ci.yml) 主机构建的 glibc 版本（升级至 `ubuntu:24.04` 或统一容器编译），并在 CI 补齐 `cargo fmt --check` 与 [installLinux.test.mjs](apps/desktop/electron/installLinux.test.mjs) 所需的 `python3-gi` 依赖顺序；
  - 为 [.github/workflows/release.yml](.github/workflows/release.yml) 补齐 Linux Electron 冒烟系统共享库及单测/Clippy/类型导出门禁；
  - 修复 [smoke-node-musl.sh](scripts/smoke-node-musl.sh) 中 Hub 与待测 `musl` 归档使用同一二进制导致 `current_exe()` 回退掩盖 `HARBOR_NODE_BIN_DIR` 查找的问题，并修正脚本与 [terminal-resize-workbench.spec.ts](tests/e2e/terminal-resize-workbench.spec.ts) 中被忽略的 `?lines=20` / `?raw=true` 查询参数。

### 阶段二 · 后端传输层、节点生命周期与 Git / Store 架构收口

- [x] **统一 Hub↔Browser / Hub↔Node 终端流协议与传输层解耦（架构 + P0/P1）**
  - 消除 [transport/ws.rs](crates/harbor-daemon/src/transport/ws.rs) 对 `AppState` / `hub::remote_node` 的反向引用，抽离清晰的终端流调度协调层，恢复单向分层依赖；
  - 配合前端实现带 `from_offset` 的重连续传与显式 `reset` 边界语义，根治浏览器 WS 每次重连叠加整段 2 MiB scrollback 的重复输出（[pty.rs](crates/harbor-daemon/src/pty.rs)、[transport/ws.rs](crates/harbor-daemon/src/transport/ws.rs)）；
  - 重构 [manager.rs](crates/harbor-daemon/src/hub/remote_node/manager.rs) 的 `wait_for_ready_client`，在检查 `is_ready()` 前 `tokio::pin!(notified); notified.as_mut().enable()` 彻底消除 lost wakeup；
  - 重构远端 PTY 订阅生命周期，消除 `PtyUnsubGuard::drop` 异步退订与 `subscribe_remote_pty` 竞态、晚到帧重建 2 MiB 僵尸 `PtyChannel` 泄漏（[client.rs](crates/harbor-daemon/src/hub/remote_node/client.rs)、[manager.rs](crates/harbor-daemon/src/hub/remote_node/manager.rs)）以及 `forward_pty_chunks` 忽略 `Lagged` 引起的 `synced_offset` 漂移；
  - 将 WS 路径里的 SSH 引导移出主读取循环异步执行，避免慢速远端建连冻结心跳与其他会话。
- [x] **收敛远端 Node 生命周期、空闲回收与协议/边界收口（架构 + P0/P1）**
  - 修复 [node/server.rs](crates/harbor-daemon/src/node/server.rs) 空闲监控改用单调时钟（消除 NTP 回拨导致 `i64 -> u64` 下溢误杀），并正确区分“无活 PTY 空闲停机”与“真孤儿超时（含活 PTY 长期失联）”；
  - 解耦 `GET /api/runtime/status`（[routes/mod.rs](crates/harbor-daemon/src/routes/mod.rs)）与 `persisted_ssh_hosts_with_sessions()`（[store/sessions.rs](crates/harbor-daemon/src/store/sessions.rs)、[routes/sessions.rs](crates/harbor-daemon/src/routes/sessions.rs)）：列表与状态轮询只读内存节点快照与持久化元数据，不得隐式唤醒已停止/归档会话对应的 SSH 主机，保证空闲停机策略生效且离线主机不阻塞 4s；
  - 加固 [ssh_bootstrap.rs](crates/harbor-daemon/src/hub/ssh_bootstrap.rs)：隧道重建失败及时清理 `session_routes` 失效 endpoint；远端数据目录按版本隔离（`v<ver>`）；隔离非 POSIX 登录 Shell（`fish`/`csh`）与 `.bashrc` stdout 噪声并避免 PID 复用误判；
  - 修复短命远端会话及 [state.rs](crates/harbor-daemon/src/state.rs) 广播 `Lagged` 丢失 `Exited`/退出码，以及已锁定标题的远端会话被 OSC 覆盖；
  - 完成 `NodeCore` 与协议边界收口：[routes/fs.rs](crates/harbor-daemon/src/routes/fs.rs) raw 文件入口统一经 `NodeCore::resolve_root_dir`；为 Phase 2 预留 `AgentHookRequest.agent_session_id` 及 Node→Hub 同步（[harbor-protocol/src/lib.rs](crates/harbor-protocol/src/lib.rs)）；[export_ts.rs](crates/harbor-protocol/src/bin/export_ts.rs) 仅导出前端公开 DTO，移出 Hub↔Node 内部类型（`AgentHookRequest`、`NodeCreateSessionRequest`、`NodeDiscoverResponse`）。
- [x] **Git 执行器、SQLite 事务与控制面 / CLI 健壮性（P1/P2）**
  - [git/diff.rs](crates/harbor-core/src/git/diff.rs)：`git diff-tree` 补 `-m --first-parent` 修复合并提交文件列表为空；`read_git_objects_batch` 超时先 `child.kill()` 再等 `write_task`；
  - [discovery.rs](crates/harbor-core/src/discovery.rs)：`discover_project_repos` 跳过越界符号链接，避免单条坏软链拖垮整个工作区 Git 状态；
  - [store/projects.rs](crates/harbor-daemon/src/store/projects.rs) 多语句写操作包裹进事务；[store/sessions.rs](crates/harbor-daemon/src/store/sessions.rs) 允许单独删除来自已下线远端主机的已退出会话；
  - [ssh/tunnels.rs](crates/harbor-daemon/src/ssh/tunnels.rs)：修复 `wait_until_forward_ready` 在本地端口被他进程占用时的假阳性；
  - 控制面与 CLI 细节：修复 `normalize_endpoint("")` 返回 `"http://"`、远端控制路由将 4xx/503 压平为 502、`restart_session` 丢失内置预设自定义参数、`save_pasted_image` 毫秒级文件名碰撞、IPv6 地址格式化（[daemon main.rs](crates/harbor-daemon/src/main.rs)、[cli client.rs](crates/harbor-cli/src/client.rs)）、`harbor projects add .` 相对路径解析与 `harbor sessions rm/kill --json` 输出（[cli main.rs](crates/harbor-cli/src/main.rs)）。

### 阶段三 · 前端状态机、订阅边界下沉、按需分包与 Electron 壳加固

- [x] **统一前端异步生命周期、WS 缓冲保序与单调状态合并（架构 + P0/P1）**
  - 在 [hubStore.ts](apps/web/src/stores/hubStore.ts) 中落地真实 `AbortController` 生命周期（`captureWorkspace` 生成并在切 Hub 时中止 `signal`），为 `deleteProject` / `renameProject` 补齐 `projectsReqSeq` 版本守卫，并修复 `deleteSession` 在 `await` 后丢失 watermark 的竞态；
  - 在 [sessionSync.ts](apps/web/src/utils/sessionSync.ts) 维护已淘汰的 `supersededGenerations` 集合，防止旧进程迟到的 `session_state_changed` 把刚重启的新会话覆写回 `stopped`；
  - 在 [hubWs.ts](apps/web/src/api/hubWs.ts) 与 [useTerminalLifecycle.ts](apps/web/src/hooks/useTerminalLifecycle.ts) 严格串行化离线输入与实时按键（未完成 `hello` + generation 校验与缓冲冲刷前，新按键进入同一队列尾部保序），并在重连订阅时携带 `from_offset` 消除终端内容翻倍；
  - 为 [StatusRunPopover.tsx](apps/web/src/components/StatusRunPopover.tsx)、[TodoPanel.tsx](apps/web/src/components/TodoPanel.tsx)（排队写入在调用 `writeSessionFile` 前再次核对 `workspaceEpoch`）、[QuickOpenModal.tsx](apps/web/src/components/QuickOpenModal.tsx)（切到不可搜索会话递增 `reqSeqRef`）、[RightSidebar.tsx](apps/web/src/components/RightSidebar.tsx)（`loadRepoLog` 闭包）统一补齐上下文代次守卫。
- [x] **下沉根级订阅、打通 `activeSurface` 路由与按查看器真懒加载（架构收口）**
  - 收敛 [App.tsx](apps/web/src/App.tsx)（`HubWorkbench`）过宽的 19 项订阅与 34 个透传 Props：让 [WorkbenchStage.tsx](apps/web/src/components/WorkbenchStage.tsx)、两侧栏、状态栏与 [AppOverlays.tsx](apps/web/src/components/shell/AppOverlays.tsx) 按叶子状态独立订阅（`activeModal === null` 时不挂弹窗数据订阅），并拆分稳定的 `SessionStatusContext`，消除 `runtimeStatus` 轮询触发整树重渲染；
  - 打通 `activeSurface`（`"global"` / `"project"`）完整切换入口与布局键路由（[workbenchStore.ts](apps/web/src/stores/workbenchStore.ts)、[workbenchSelectors.ts](apps/web/src/stores/workbenchSelectors.ts)），修正 `spawnAndActivateSession`、`restartSession`、`tryConsumeNotification`、`jumpToNextAttentionSession`、文件预览与 `togglePreviewStage` 对 `project_id` 的隐式假设；
  - 拆分 [PreviewBodyRouter.tsx](apps/web/src/components/preview/PreviewBodyRouter.tsx) 中的重型查看器（CodeMirror、Markdown、Diff、Media）为独立动态分包，打开图片/PDF 不再拉取 CodeMirror 与 Markdown；
  - 重构 [ChunkErrorBoundary.tsx](apps/web/src/components/ChunkErrorBoundary.tsx) 与 [PreviewPaneHost.tsx](apps/web/src/components/PreviewPaneHost.tsx) / [AppOverlays.tsx](apps/web/src/components/shell/AppOverlays.tsx) 的懒加载工厂，消除模块级已 rejected `React.lazy()` 单例卡死，确保 chunk 短暂 404 后 Retry 或重开弹窗可真正恢复。
- [x] **预览、终端与工作台交互回归修复（P1/P2）**
  - [PreviewStage.tsx](apps/web/src/components/PreviewStage.tsx)、[previewStore.ts](apps/web/src/stores/previewStore.ts)、[workbenchStore.ts](apps/web/src/stores/workbenchStore.ts)：Cancel 编辑清掉脏 `draftContent` 恢复 LRU 回收；正确更新 `lastScrolledSeqRef` 并在消费后清空 `scrollToLineTarget`；切 Tab 清理 `annotatingRef` / `deliveryError` 并绑定目标路径；被取消或失败的 `loadPreview` 不再覆写 `viewMeta`；`removeSessions` 同步清理 `lastClosedPreview` 与 `scrollToLineTarget`；
  - [TerminalPane.tsx](apps/web/src/components/TerminalPane.tsx) 与 [useTerminalLifecycle.ts](apps/web/src/hooks/useTerminalLifecycle.ts)：将禁用输入判断由 `process === "stopped"` 改为 `process !== "running"`（已退出进程不可继续输入/粘贴）；
  - [workbenchStore.ts](apps/web/src/stores/workbenchStore.ts) 切 Hub 时退出 Stage 最大化避免两侧栏卡死隐藏；[ArchivedView.tsx](apps/web/src/components/sidebar/ArchivedView.tsx) 点击归档会话不再持久化幽灵 Tab；[hubClient.ts](apps/web/src/api/hubClient.ts) 去掉 `GET` 多余头避免无谓 CORS preflight。
- [x] **Electron 桌面壳与开发脚本加固（P1/P2）**
  - [main.mjs](apps/desktop/electron/main.mjs) 与 [daemonBootstrap.mjs](apps/desktop/electron/daemonBootstrap.mjs)：为 `refreshDaemonBootstrap` 增加并发去重；启动内嵌 daemon 显式传 `--mode hub` 并监听异常退出更新状态；`HARBOR_REMOTE_HUB=1` 不再阻塞首个窗口 8 秒；macOS 无窗口时点击原生通知重新打开主窗口；
  - [dev.mjs](apps/desktop/electron/dev.mjs)：启动失败时可靠清理子 Vite 进程。

### 阶段四 · 边角清理、测试补强、文档同步与 Gate 4 最终签收

- [x] **开发容器、发布脚本与自动化测试补齐**
  - 修复 [docker/dev-remote/entrypoint.sh](docker/dev-remote/entrypoint.sh)（及 [compose.yml](docker/dev-remote/compose.yml)、[.env.example](docker/dev-remote/.env.example)、[dev-remote README](docker/dev-remote/README.md)）为回环开发容器补齐显式 `HARBOR_NODE_AUTH_TOKEN` / `HARBOR_NODE_ALLOW_UNAUTHENTICATED` 鉴权配置，消除开箱 401；
  - 修复 [package-release.sh](scripts/package-release.sh)（及 [package-node-musl.sh](scripts/package-node-musl.sh)）可执行权限（`0755`）、macOS `COPYFILE_DISABLE=1` 及预发布 SemVer tag 解析，并在 [installLinux.test.mjs](apps/desktop/electron/installLinux.test.mjs) 补齐回归用例；
  - 增强 [check-web-bundle.mjs](scripts/check-web-bundle.mjs) 禁止 `PreviewStage` / `addon-webgl` 回流进首屏入口；
  - 修复 [remote-ssh.spec.ts](tests/e2e/remote-ssh.spec.ts) 硬编码 `target/debug/harbor`（改用 `resolveBinary("harbor")`）并更新 [capture-ui.spec.ts](tests/e2e/capture-ui.spec.ts) 文案；新增 [codeMirrorMergePatch.test.ts](apps/web/src/components/codeMirrorMergePatch.test.ts) 验证 `@codemirror/merge` 补丁全部三项不变量。
- [x] **死代码、CSS 债务与仓库卫生清理**
  - 清理已废弃字段、函数与旧 SFTP 文案：`OscEvent::Notify.inferred_state`（[osc.rs](crates/harbor-daemon/src/osc.rs)）、`ParsedSshTarget.suggested_alias`（[ssh_config.rs](crates/harbor-core/src/ssh_config.rs)）、`SessionMeta.in_alt_screen`（[pty.rs](crates/harbor-daemon/src/pty.rs)）、`read_safe_prefix`（[path.rs](crates/harbor-core/src/path.rs)）、`hubWs.resubscribeSession()`（[hubWs.ts](apps/web/src/api/hubWs.ts)）、`"Connecting Harbor Node..."`（[FileTreePanel.tsx](apps/web/src/components/sidebar/FileTreePanel.tsx)）、`"Read-only workspace"`（[TodoPanel.tsx](apps/web/src/components/TodoPanel.tsx)）；
  - 清理重复 CSS 规则块（`.project-card`、`.project-title`、`.audio-preview-stage`）并提取 `--accent-rgb: 217, 138, 84` 统一 3 组漂移铜色 RGB 值；
  - 清理本地残留的 `.claude/worktrees/`（4 个已合入旧 worktree）与 `artifacts/` 目录。
- [x] **架构与契约文档全量同步**
  - 同步更新 [README.md](README.md)、[protocol.md](docs/protocol.md)、[architecture.md](docs/architecture.md)、[ADR 0005](docs/adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md)、[HANDOFF.md](docs/HANDOFF.md)、[roadmap.md](docs/roadmap.md)、[DESIGN.md](docs/DESIGN.md) 与 [e2e-baseline.md](docs/e2e-baseline.md)，消除 v3/SFTP、`/api/fonts`、不存在文件路径及协议默认值漂移。
- [x] **Gate 4 实机验收阻断修复（Mac 远端连 Hub 验收暴露，方案见 [gate4-terminal-reattach-and-transport-plan.md](docs/gate4-terminal-reattach-and-transport-plan.md) 与 [ADR 0006](docs/adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md)）**
  - [x] **终端退出重开全量重放 / `agy` 从头滚到尾（P0）**：已干净升级 `PROTOCOL_VERSION = 5`；引入基于 `libghostty-vt`（`10 MiB` 干净历史 + `?1049h`/`DECSCUSR`/`DECTCEM` `?25h`/`?25l`/`?2026` 保护）的 [Shadow VT Actor](crates/harbor-daemon/src/vt/ghostty.rs) 与 `yawc 0.5`（`permessage-deflate` + 3 通道优先级 + `96/16/8 KiB` 按会话信用流控 + `>512 KiB` 慢客户端快照追平）[transport/ws.rs](crates/harbor-daemon/src/transport/ws.rs)；采用方案 2A（冷重连 `≤ 1,000` 行压缩 VT 快照免信用停顿一次性水合 + 在线 `scrollback: 10000` + 顶部轻量历史横幅 `Showing latest X / Y` / `Load +2,000` / `Full History` + 右键 `Open Full History` 只读预览 Tab [TerminalPane.tsx](apps/web/src/components/TerminalPane.tsx)）。
  - [x] **Resize 拖动屏闪、松手延迟与 `agy` 主屏错乱（P1）**：已在 [resizeDragState.ts](apps/web/src/utils/resizeDragState.ts)、[useTerminalSizing.ts](apps/web/src/hooks/useTerminalSizing.ts)、[useTerminalLifecycle.ts](apps/web/src/hooks/useTerminalLifecycle.ts)、[terminalFit.ts](apps/web/src/utils/terminalFit.ts) 与 Electron `will-resize`/`resized` 移除 `60ms + 100ms` 串联重置，实现分屏/侧栏/窗口拖动期同步冻结前后端 resize 与松手 `0ms` 提交、`150ms` OS 窗口防抖、`PtySync` 前零多余 `SIGWINCH`、后端 `PrebufferHold` 三段式 `agy` resize 吸收（`25ms / 45ms / 1500ms`，`RESIZE_WATCH_WINDOW = 2000ms`）、前端 `proposeTerminalDimensionsSafely` 延迟 `term.resize()` 原子切换（`1800ms` 兜底）、`rAF` 合并写入与 [webglPool.ts](apps/web/src/api/webglPool.ts) 图集刷新。
  - [x] **macOS Markdown 超链接 `Ctrl+Click` 不跳转与链接交互对齐（P1）**：[MarkdownPreviewBody.tsx](apps/web/src/components/preview/MarkdownPreviewBody.tsx) 保持原生单击/`Cmd+Click` 跳转与 `Ctrl+Click` 右键菜单，补充解析路径悬停 `title` 提示及远端 Hub 越界外链可见 toast 提示。
- [ ] **Gate 4 最终退出签收**
  - [x] 全套本地自动化门禁全绿（`cargo fmt --check`、Clippy `-D warnings`、Rust 单测 197 项、Vitest 25 文件 / 98 项、桌面单测 15 项、`check:e2e`、生产包体 `940.05 kB / 1100 kB`、`check-versions`、静态 `x86_64-unknown-linux-musl` `harbor-daemon` 构建与 `--version` 验证、Playwright `terminal-resize-workbench` + `terminal-reattach-workbench` 共 6 项全过，含模拟 `45 KB/s + 200ms RTT` 弱网 `414ms` / `1820 wire bytes` 冷重连与三段式 `agy` 延迟重排验证）；
  - [ ] 完成终端架构收口后的 **Linux 物理桌面真机 IME 复核**、GitHub Actions CI/Release `x86_64-unknown-linux-musl` + Zig `0.17.1` 构建验证，以及 **Mac/Hub 双端重连/Resize 实机复核签收**。

---

## 非阻塞待办（不阻塞 Phase 2 准入）

- [ ] **按版本补采供应商信号**：对 Claude Code / Codex / Agy 三个 CLI 分别验证真实工具审批、模型主动提问、取消和异常，保留缺少可靠信号的降级展示（已有样本与协议表见 [agent-state-and-workbench-icons.md](docs/agent-state-and-workbench-icons.md)）。
- [ ] **SSH 引导分阶段进度反馈**：在 [NewSessionModal.tsx](apps/web/src/components/NewSessionModal.tsx) 中展示 SSH 节点引导状态（探测 / 上传二进制 / 建立控制隧道 / 启动完成），提升慢网络下的可见性。

---

## Phase 2（侵入式 Agent CLI 改造 · Hook · 精确 Resume · 多机与协同编排）

> 原规划或讨论中需要向外部 Agent CLI（`claude`、`codex`、`agy` 等）注入配置/Hook 或依赖其内部会话格式的改造，统一在此阶段推进：

- [ ] **注意力分配（Phase 2 重点）：把每个 Session 当作一个 IM 联系人。** States 跨 Project 展示联系人：列表直接说明谁在等我、在等什么、等了多久，区分待输入与未读结果。打开联系人可看相关线程和事件、跳回原 TUI；读过消息不等于已处理请求。沿用现有 Session 状态，不另建收件箱或状态机。保留从 States 新建群聊、不必先选 Project 的入口。
- [ ] **后台 Session 快速预览**：从联系人或侧栏只读查看最近输出，再决定是否打开。验收：预览另一个 Session 不切换当前工作区、不抢焦点、不发送输入或改变 PTY 尺寸。
- [ ] **Git Diff 易用性**：在现有 Staged / Unstaged、Unified / Split 上补充简单的查找和修改块跳转，可切换忽略空白；默认仍直接展示实际变更。不做 Reviewed 标记、审阅进度、上次审阅或逐轮 Agent 对比，也不增加 PR 专用流程。
- [ ] **文件批注：把修改意见一次发给 Agent。** 在文件、源码行或 Diff 上逐处说明怎么改；允许对整份文件留言（包括 Markdown），也可给这批意见写一条可选总评。沿用任务草稿保存跨文件批注和终端摘录，不另建 Review 系统。发送前显示来源和目标 Session，确认后一次投递；刷新或投递失败均不丢草稿，单次 `To TUI` 仍可用。
- [ ] **预览文件自动刷新**：Agent 或外部工具修改已打开的文件后，更新对应 Tab，保留阅读位置和批注；原文变化导致批注无法定位时保留内容并提示，不静默贴到其他行。本地有未保存编辑时提示外部变化，不覆盖草稿。多方案、多图片继续用已有 Tab 分屏，不新增比较器。
- [ ] **人工发起的跨 Agent 交接（Handoff，Phase 2）**：用户确认目标、已验证结论、未决问题和随附材料后交给目标 Session；区分工作树变更与 Agent 自身历史，不把交接等同于精确 Resume。
- [ ] **轻量无感 Hook 与 `agent_session_id` 动态追踪 / 精确 Resume**
  - 基于 Gate 4 已落地的 `SessionKind`（`Shell` / `AgentCli`）与 `agent_session_id` 存储字段，通过轻量不污染全局的 Hook 入口（`harbor hook --ingest` / 会话级配置注入）+ `/proc/<pid>/fd` + `OSC 7501` 捕捉 `/clear`、`/resume` 带来的内部会话 ID 切换，实现带精确 ID 的一键 Resume（`agy --resume <id>`、`claude --resume <id>`、`codex resume <id>`）。
  - Settings 提供 Agent CLI 探测与一键模板安装/卸载向导。
- [ ] **零侵入 Daemon 调度总线与父子任务编排（CLI + MCP）**
  - 基于已落地的 `harbor sessions ls/tail/paste`，补全 `harbor msg send`、`harbor spawn`、`harbor mcp` 本地 MCP Server 与基于状态信箱的安全唤醒。
  - 前端呈现父子会话层级树、任务卡片与全局调度状态。
- [ ] **轻量 Git Worktree 派生**（远端同版本 `harbor-daemon --mode node` 自动探测与部署已在 Gate 4 落地）
  - 支持从“新建 Session”快速 `git worktree add` 派生隔离工作区并在审阅后安全清理。

---

## 已完成里程碑归档（v0.2.0 – Gate 4 Waves 0–5）

- [x] **Phase 1 & 1.5（`v0.2.0` 基线）**：`Project → Session` 两层模型、多仓 Git 面板、多 Tab / 自由分屏工作台、CodeMirror 6 预览/Diff/编辑、富媒体（PDF/图片/视频/CSV/Mermaid/HTML 画廊）、10 套终端主题与连字、全局快捷键、Linux `.desktop` 注册与 Docker 远端测试容器（详见 [roadmap.md](docs/roadmap.md)）。
- [x] **行为基线与日常痛点修复（Gate 4 步骤 1–3）**：后台 Electron 冒烟、原生 Linux Fcitx 5 IME 右边界真机签收、选区 → TUI 精准投递、右键菜单定位、终端超链接去重、统一 2px 实心焦点条与本地文件原生打开（详见 [e2e-baseline.md](docs/e2e-baseline.md)）。
- [x] **Daemon / 前端职责划分（[ADR 0004](docs/adr/0004-daemon-frontend-responsibilities.md)）**：字体完全归前端、WS `Hello` 握手后按资源增量刷新、协议由 daemon 显式下发 `capabilities` 与独立 `forward_ssh_host`。
- [x] **Gate 4 Waves 0–5 初版重构（`bc71346`，[ADR 0005](docs/adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md) / [refactor plan](docs/phase2-architecture-refactor-plan.md)）**：`PROTOCOL_VERSION = 4`、`NodeCore` + SSH 自动引导 `harbor-node`、独立 SQLite worker、`agy` resize/闪烁修复与 `vte` alt-screen 追踪、前端 6 个 Zustand Store 与首屏 JS `< 1.1 MB`、组件/CSS `@layer` 拆分、隔离 E2E 基线与静态 `musl` Node 打包链。
