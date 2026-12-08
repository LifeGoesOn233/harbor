# Harbor 全项目架构评估、精简重构与 Phase 2 准入设计方案

> **文档状态**：已定稿（`1B · 2A · 3B[v4] · 4A · 5C · A2 · 策略②`，可直接启动 Wave 0） · **日期**：2026-12-08 · **基线版本**：`v0.2.1`（`main` @ `840a3fb`）  
> **对应清单**：[TODO.md · 第 4 关：全项目架构评估、精简重构与 Phase 2 准入](../TODO.md#L162-L175) · [ADR 0004](adr/0004-daemon-frontend-responsibilities.md) · [roadmap.md](roadmap.md)

---

## 1. 启动条件核对与代码库画像

### 1.1 第 4 关启动条件已满足

对照 [TODO.md](../TODO.md#L140-L163) 与 [e2e-baseline.md](e2e-baseline.md#L53-L55)，进入整体重构前约定的步骤 1–3 修复与功能已全部收口：
- **行为基线与真机签收**：Rust 工作区 91 项单测与 Clippy 通过；Playwright 5 套基线（`web` / `remote` / `node` / `electron` / `ime-right-edge`）35 项全绿；Linux X11 + Fcitx 5 原生候选窗（第 93 列）与物理桌面 IME 均已确认验收。
- **第 4 关范围约束**：本轮评估覆盖全项目——工作台与桌面壳、终端/编辑器集成、Hub/Node 架构、协议与持久化、构建与测试体系及仓库卫生——不得把已认定的结构性债务或半套迁移带入 Phase 2。

### 1.2 代码库规模与结构画像（实测 ~43.0K LOC）

| 层级 | 目录 / 模块 | 规模（LOC） | 当前关键热点文件 |
| :--- | :--- | ---: | :--- |
| **共享协议** | `crates/harbor-protocol/` | 996 | [lib.rs](../crates/harbor-protocol/src/lib.rs) (881) · [export_ts.rs](../crates/harbor-protocol/src/bin/export_ts.rs) (115) |
| **核心领域引擎** | `crates/harbor-core/` | 3,554 | [git.rs](../crates/harbor-core/src/git.rs) (1,605) · [fs.rs](../crates/harbor-core/src/fs.rs) (565) · [ssh_config.rs](../crates/harbor-core/src/ssh_config.rs) (542) · [search.rs](../crates/harbor-core/src/search.rs) (372) |
| **常驻守护进程** | `crates/harbor-daemon/` | 8,197 | [node.rs](../crates/harbor-daemon/src/node.rs) (1,769) · [state.rs](../crates/harbor-daemon/src/state.rs) (1,321) · [pty.rs](../crates/harbor-daemon/src/pty.rs) (1,086) · [ssh.rs](../crates/harbor-daemon/src/ssh.rs) (781) · [routes/sessions.rs](../crates/harbor-daemon/src/routes/sessions.rs) (649) |
| **CLI 客户端** | `crates/harbor-cli/` | 302 | [main.rs](../crates/harbor-cli/src/main.rs) (302) |
| **Web 前端 TS/TSX** | `apps/web/src/`（不含 CSS） | ~16,200 | [App.tsx](../apps/web/src/App.tsx) (2,367) · [WorkbenchStage.tsx](../apps/web/src/components/WorkbenchStage.tsx) (1,437) · [RightSidebar.tsx](../apps/web/src/components/RightSidebar.tsx) (1,255) · [PreviewStage.tsx](../apps/web/src/components/PreviewStage.tsx) (1,232) · [TerminalPane.tsx](../apps/web/src/components/TerminalPane.tsx) (1,043) · [LeftSidebar.tsx](../apps/web/src/components/LeftSidebar.tsx) (1,023) · [client.ts](../apps/web/src/api/client.ts) (909) · [workbenchLayout.ts](../apps/web/src/utils/workbenchLayout.ts) (860) |
| **前端样式** | `apps/web/src/styles/` | 4,635 | [preview.css](../apps/web/src/styles/preview.css) (1,162) · [sidebar.css](../apps/web/src/styles/sidebar.css) (1,113) · [layout.css](../apps/web/src/styles/layout.css) (757) · [modals.css](../apps/web/src/styles/modals.css) (637) · [workbench.css](../apps/web/src/styles/workbench.css) (613) |
| **桌面壳** | `apps/desktop/electron/` | 391 | [main.mjs](../apps/desktop/electron/main.mjs) (260) · [dev.mjs](../apps/desktop/electron/dev.mjs) (85) · [preload.cjs](../apps/desktop/electron/preload.cjs) (46) |
| **E2E 测试** | `tests/e2e/` | 5,033 | [workbench.spec.ts](../tests/e2e/workbench.spec.ts) (1,690) · [harborEnv.ts](../tests/e2e/helpers/harborEnv.ts) (373) |
| **仓库衍生与临时积压** | — | — | `.claude/worktrees/` **7.9 GB**（4 个过期 worktree，Git 未 ignore）· `artifacts/` **112 MB**（35 个子目录）· `crates/harbor-protocol/bindings/` 268 KB |

### 1.3 总体架构评估结论

> **核心判断**：Harbor 当前的顶层架构选择（`harbor-daemon` Rust 常驻后台 + 极薄 Electron 壳 + Web SPA）在工程实践与真实桌面验证上**完全成立**；从概念上，后端天然分为**第一层 Hub 控制面**与**第二层执行面（以统一 `NodeCore` 为核心）**。当前绝大多数摩擦、Bug、性能问题与 Phase 2 阻力，来自 **Phase 1 快速演进中尚未收口的边界、双真源状态、Hub/Node 4 重重复路由，以及“前端 ⇄ Hub 控制面 ⇄ 执行面”未真正按层分离**，而不是技术栈本身选型失误。
>
> **Phase 1 / Phase 2 明确界限**：通过 SSH 自动部署并管理 Harbor 自身的 `harbor-daemon --mode node` **不侵入任何外部 Agent CLI/TUI**，因此将其提前纳入本轮准入重构以彻底统一后端执行面；**Phase 2 严格聚焦**于外部 Agent CLI Hook 注入与精确 Resume、IM 式 States/Threads 视图、任务草稿箱与 Handoff 交接、CLI/MCP 编排总线及 Git Worktree 派生。

---

## 2. 技术栈与演进路线决策

遵循 [TODO.md](../TODO.md#L165)「不预设保留 React，也不为重写而重写」原则，基于实测代码与已有证据对比 4 条候选路线：

| 方案 | 工程成本与风险 | 解决的核心问题 | 遗留风险 / 破坏项 | 评估结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：局部修补**（仅做 ADR 0004 三条 + 零散拆组件） | 低 | 完成字体/按资源刷新/能力标识表面对齐 | 留存 `App.tsx` 上帝组件、Hub/Node 4 重重复、`ws.rs` 断流、SQLite 阻塞、SSH/Git 性能隐患、布局模型强绑 `Project -> Session`，债务直接带入 Phase 2 | **否决**（不满足退出条件） |
| **方案 B（推荐）：保留核心栈（Rust + React 19 + Thin Electron），执行架构级边界重划与核心层重构** | **中（可控，拆 6 个 Wave 渐进交付，每波以 E2E 基线闭环）** | 根治前后端所有已定位的可靠性漏洞、4 重重复代码、双真源状态、首屏包体膨胀与 Phase 2/3 结构性阻塞，并补齐前后端单测/集成测试 | 保留 ~120 MB Electron 分发体积及极薄的 xterm/CodeMirror 适配层 | **强烈推荐** |
| **方案 C：更换前端 UI 框架**（迁至 Solid / Svelte / Vue） | 高（重写 ~16.2K LOC TSX + 测试适配） | 自带细粒度响应式 | **找错病灶**：Harbor 的性能热路径在命令式引擎 `@xterm/xterm`（Binary WS 直写）和 `CodeMirror 6`（事务更新），React 仅包裹外壳；当前重渲染来自 `App.tsx` 39 个 `useState` + 65+ 内联回调击穿 `React.memo`。换框架对 `node.rs`、`state.rs`、IME、`@codemirror/merge` 补丁、`WebContentsView` 遮挡零收益，反而可能破坏 `TerminalSlot` 保活与焦点时序 | **否决** |
| **方案 D：更换桌面壳或原生重写**（回退 Tauri/WebKitGTK 或全量 Rust GPUI） | 极高（数月级，推翻全部渲染与测试基线） | 更小运行时体积与内存 | **与已证实证据和路线图冲突**：[ADR 0002](adr/0002-electron-desktop-shell.md) 已实证 Linux X11 + NVIDIA 下 WebKitGTK 存在 DMA-BUF 合成停顿；刚签收的 Linux Fcitx 5 IME 与 96 DPI 次像素渲染基线作废；纯原生 UI 还会破坏 [roadmap.md](roadmap.md#L130-L133) Phase 3 的浏览器/移动端远程操控与 `WebContentsView` 内置浏览器 | **否决** |

### ADR 冲突裁决与文档更新计划
- **`ADR 0003` vs `ADR 0004` 冲突**：[ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md#L29) 原先约定由 daemon 提供 `GET /api/fonts`（`fc-list`），而 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md#L16)（2026-12-07 接受）已明确裁决「字体发现完全归前端，daemon 无需提供字体接口」。本轮需同步修订 ADR 0003 对应条款。
- **拟新增 `ADR 0005`**：记录本次全项目架构治理的边界决策——`PROTOCOL_VERSION = 4` 干净断代（不背负 v3 线协议兼容）、统一 `NodeCore`（`Local ≡ SSH Managed Node ≡ Direct Remote Node`）、移除 `russh-sftp` / `SshWorkspaceFs`、Node Bearer Token 隧道鉴权、Linux `musl` 静态 Node 二进制策略、`zustand` Store 分层、泛化 `WorkspaceSurface` 与 `OverlayStore`、SQLite Worker 化、Electron 安全边界与测试金字塔。
- **Wave 5 同步更新设计文档**：更新 [architecture.md](architecture.md) 原则 4（由“零安装 SSH/SFTP”收敛为“基于标准 OpenSSH 零手动配置自动引导 `harbor-node`”）与 [roadmap.md](roadmap.md)（将远端 Node 自动部署从 Phase 2 前移至本轮统一底座）。

---

## 3. 全项目诊断清单（实证与源码定位）

### 3.1 可直接删除的复杂性与冗余

#### A. Rust 后端与协议冗余
1. **`GET /api/fonts` 及后端字体扫描**：[routes/mod.rs:50, 195-252](../crates/harbor-daemon/src/routes/mod.rs#L50) 在 daemon 侧调用 Linux 专用的 `fc-list : family`。远程 Hub 返回的是服务器字体而非用户屏幕字体，macOS 无 `fontconfig` 时返回空，直接违反 ADR 0004。
2. **死协议类型与死代码**：
   - `RemoteTarget`（[lib.rs:63-71](../crates/harbor-protocol/src/lib.rs#L63-L71)）与 `From<RemoteTargetConfig> for RemoteTarget`（[config.rs:56-82](../crates/harbor-core/src/config.rs#L56-L82)）：零运行时调用方。
   - `ProjectLayoutKind`（[lib.rs:77-81](../crates/harbor-protocol/src/lib.rs#L77-L81)）：`discover_project_repos` 每次计算后在 daemon 全部以 `_` 丢弃，前端零使用。
   - `LocalWorkspaceFs::read_file_raw`（[fs.rs:299](../crates/harbor-core/src/fs.rs#L299)）：除单元测试外无人调用。
   - `OscEvent::Notify.inferred_state`（[osc.rs:21](../crates/harbor-daemon/src/osc.rs#L21)）：恒为 `None`，[pty.rs:840](../crates/harbor-daemon/src/pty.rs#L840) 直接忽略。
   - `ParsedSshTarget.suggested_alias`（[ssh_config.rs:144](../crates/harbor-core/src/ssh_config.rs#L144)）：从未读取。
   - `DaemonManifest`（[lock.rs:10](../crates/harbor-daemon/src/lock.rs#L10)）：daemon 写入 `daemon.json`，但 `harbor-cli` 和 Electron 从未读取。
3. **决策 `3B + 5C` 解锁的大规模减重（本轮直接删库删层）**：
   - **整块移除 `russh-sftp` 依赖、`SshWorkspaceFs` 与 `RemoteSshShell`**：删掉 [ssh.rs](../crates/harbor-daemon/src/ssh.rs) 中 ~450 行独立 SFTP 文件浏览栈以及 [pty.rs](../crates/harbor-daemon/src/pty.rs) 中全部 `RemoteSshShell` PTY 拉起分支（决策 `A2`：不保留 `SshShell` 兜底，彻底收口为单一执行模型）。
   - **整块移除 `PROTOCOL_VERSION = 3` 向后兼容垫片**：
     - 删除 `SessionSummary` 顶层冗余双真相 `state` 与 `exit_code`（唯一真相收敛为必填 `facts: SessionFacts`）；
     - 删除 `Option<SessionCapabilities>` 缺失时的前端/旧 Hub 保守回退猜测分支；
     - 删除把位置与负载混为一谈的旧 `SessionKind` 枚举；
     - 删除 `DELETE /node/sessions/{id}` 旧版 `204` 兼容分支、`AgentHookRequest` 无 `generation` 旧格式兼容分支，以及旧 Hub 兼容测试包袱。
4. **`ts-rs` 双份产物与孤儿文件风险**：
   - 66 个 `#[ts(export)]` 类型在 `cargo test` 时向 gitignored 的 `crates/harbor-protocol/bindings/` 写一份；[export_ts.rs:28-86](../crates/harbor-protocol/src/bin/export_ts.rs#L28-L86) 又手工列举 59 个（漏列 `SessionFacts` 等 7 个仅靠传递导出）写向 `apps/web/src/generated/`。
   - `export_ts.rs` **从不清空目标目录**，删除或重命名 Rust 类型后，旧 `.ts` 文件会永久滞留并继续被扫描写入 `index.ts`；CI 仅执行 `git diff --exit-code` 也漏检未追踪孤儿文件。
   - 21 个前端完全不消费的 Hub↔Node 内部 DTO（如 `NodeCreateSessionRequest`、`NodeDiscoverResponse`、`AgentHookRequest`、`RemoteTarget`）被直接倾倒进前端 `generated/`。

#### B. 前端状态冗余、旧代码与首屏包体膨胀
1. **`SessionPreviewState` 三真源与 12-Tab 截断 Bug**：
   - [previewState.ts:40-49](../apps/web/src/utils/previewState.ts#L40-L49) 同时维护顶层单预览字段（`open`/`target`/`descriptor`/`loading`/`error`/`view`）和 `tabs[]`，而真正控制打开哪些 Tab 的是 [workbenchLayout.ts](../apps/web/src/utils/workbenchLayout.ts)。[App.tsx:564-793](../apps/web/src/App.tsx#L564-L793) 用 ~230 行代码手工保持两者同步。
   - `sessionPreviews.tabs` 硬上限为 `MAX_PREVIEW_TABS = 12`（[previewState.ts:4](../apps/web/src/utils/previewState.ts#L4)），而 `workbenchLayout` 无上限；当单会话打开第 13 个预览 Tab 时，旧 Tab 状态被驱逐出 `sessionPreviews`，导致界面中仍在的 Tab 卡在 `loading = true` 或被反复重拉。
2. **预览器冗余代码**：[PreviewStage.tsx:95-177, 1044-1144](../apps/web/src/components/PreviewStage.tsx#L95-L177) 保留了 ~200 行旧 raw-DOM Diff 解析/渲染回退、`localAnnotationsMap` 重复状态（[L220](../apps/web/src/components/PreviewStage.tsx#L220)），以及死 props `hideTabBar`（[L86](../apps/web/src/components/PreviewStage.tsx#L86)）与 `onClose`（[L90](../apps/web/src/components/PreviewStage.tsx#L90)）。
3. **首屏强预加载 2.52 MB JS**：
   - `apps/web/dist/index.html` 在首屏 `modulepreload` 了 `index` (557 KB) + `markdown` (**1,079 KB**) + `xterm` (507 KB) + `codemirror` (380 KB)。
   - 根因是 [markdown.ts:2](../apps/web/src/utils/markdown.ts#L2) 全量 `import hljs from "highlight.js"`（引入全部 ~190 种语言定义），且 `PreviewStage` 静态引入了 `markdown.ts`、`CodeMirrorDocumentView` 与 `CodeMirrorDiffView`。
4. **CSS 冗余与 Token 漂移（4,635 LOC）**：
   - 约 14 个遗留未用选择器（`.tab-strip`、`.mini-select`、`.env-switcher`、`.session-context-pill`、`.git-summary-bar`、`.preview-toolbar`、`.wb-drop-overlay` 等）。
   - 同文件重复定义覆盖（如 `sidebar.css:16` vs `:109` `.project-card`；`:46` vs `:110` `.project-title`；`preview.css:398` vs `:502` `.audio-preview-stage`）。
   - 24 处裸 Hex + 96 处裸 `rgba/rgb` 字面量，其中暖铜色出现 3 套冲突 RGB（`217,138,84` vs `212,160,84` vs `218,160,109`）；TSX 中散落 **174 处内联 `style={{...}}`**。

---

### 3.2 影响可靠性的高危耦合与隐患

| 级别 | 模块与源码定位 | 问题根因与可观测故障模式 |
| :--- | :--- | :--- |
| **P0** | [routes/ws.rs:64-72](../crates/harbor-daemon/src/routes/ws.rs#L64-L72) + [pty.rs:124-153](../crates/harbor-daemon/src/pty.rs#L124-L153) | **WS 控制事件循环遇到 `Lagged` 永久退出**：`while let Ok(evt) = events_rx.recv().await` 在通道溢出后直接终止推送任务，连接不报错也不重连，客户端从此永远收不到状态/项目/通知事件；同时 `pty.rs` 的 1s watchdog 因纯流量 `activity` 自增 `seq`，每秒向全网广播完整 `SessionStateChanged`，极易打满 256 槽通道。 |
| **P0** | [routes/sessions.rs:115-151](../crates/harbor-daemon/src/routes/sessions.rs#L115-L151) + [state.rs:662-705](../crates/harbor-daemon/src/state.rs#L662-L705) | **请求级远程全节点串行扫描风暴**：每次 `fs/*`、`git/*`、`forwards/*`、`stop`/`restart`/`update` 都调用 `resolve_session_summary`；对非本地活会话（所有 SSH / Stopped / RemoteNode 会话），会**串行**请求 DB 中全部远端节点的 `GET /node/sessions`（每个 3s 超时）；接着 `hydrate_session` 在 `repos.is_empty()`（所有非 Git 目录必中）时再向节点发 `GET /node/discover`。`runtime_status` 亦会完整重跑 `collect_all_sessions`。 |
| **P0** | [node.rs:72-117](../crates/harbor-daemon/src/node.rs#L72-L117) / [L790-L833](../crates/harbor-daemon/src/node.rs#L790-L833) / [L1376-L1424](../crates/harbor-daemon/src/node.rs#L1376-L1424) | **Hub↔Node 传输可靠性与安全缺口**：(1) `/node/*` 无鉴权且接受任意 `root_path`；(2) `session_routes` 仅存内存，Hub 重启后首轮同步前 WS 订阅/输入/paste/hook 静默失联；(3) 控制 WS 无 Ping/Pong 心跳且无指数退避，输入帧用 `try_send` 静默丢键；(4) 所有节点错误（含 400/404）在 Hub 被压扁成 `502 BAD_GATEWAY`；(5) `read_file_raw` 设置 `300s` 总超时，长视频播放 5 分钟后断流。 |
| **P0** | [state.rs:25, 56-89, 764-882](../crates/harbor-daemon/src/state.rs#L25) | **SQLite 阻塞 Tokio + 非事务迁移 + 锁竞争**：同步 `std::sync::Mutex<Connection>` 直接在异步工作线程跑 SQL（`list_projects` 还有 N+1 查询）；缺 `busy_timeout`、`foreign_keys`、外键和索引；v2→v3 迁移未包事务且无 `user_version`；`on_exit` 在持有 `ManagedSession.meta` 锁时同步写 DB；后台 `events_tx` 落盘任务在 `Lagged` 时漏写；`PtyManager` 与 `routes/sessions.rs` 重复发送 `SessionsChanged`/`SessionStateChanged`。 |
| **P1** | [git.rs:510-764](../crates/harbor-core/src/git.rs#L510-L764) / [fs.rs:200-396](../crates/harbor-core/src/fs.rs#L200-L396) | **Git 子进程风暴、无界内存与路径安全不一致**：`get_structured_diff` 串行 fork 最多 80 次 `git show` 且在内存中无界缓冲完整 stdout 后才截断；全部 `git`/`rg` 命令缺 `kill_on_drop(true)` 与超时；多处忽略 `git` 退出码；`discard_repo_file(untracked=true)` 未先校验文件确实 untracked；`fs.rs` 仅 `open_gallery_asset` 使用 `cap_primitives` 防符号链接逃逸，其余读写只做词法 `..` 校验。 |
| **P1** | [ssh.rs:567, 711](../crates/harbor-daemon/src/ssh.rs#L567) | `active_ssh_hosts` 使用 `split_once(':')` 解析 `target_key`，会破坏 `user@host:2222` 与 IPv6；端口转发用固定 `250ms` 睡眠盲判成功，高延迟连接报假成功且异常退出不发 `PortForwardsChanged`；`sftp_pool` 永不淘汰；`SshWorkspaceFs` 丢弃 `stderr` 句柄。 |
| **P1** | [App.tsx:313-370, 1848-2076](../apps/web/src/App.tsx#L313-L370) | **前端渲染击穿与请求风暴**：`HubWorkbench` 持有 39 `useState` + 15 `useRef`，向 `WorkbenchStage`(46 props)、`LeftSidebar`(22 props)、`RightSidebar`(12 props) 传递 65+ 个内联箭头函数，使全部 `React.memo` 失效；初连/重连因挂载、`onStatus(true)`、`hello` 触发 2–3 轮 7 接口全量并发（14–21 请求）；`projects_changed` 与本地操作后全量重拉；35 个 REST 方法仅 1 个支持 `AbortSignal`；`TodoPanel` 与 `RightSidebar.runRepoAction` 切换 Session 无防串态守卫。 |
| **P1** | [WorkbenchStage.tsx:384-416](../apps/web/src/components/WorkbenchStage.tsx#L384-L416) / [PreviewStage.tsx](../apps/web/src/components/PreviewStage.tsx) | **Keep-Alive 策略错位与分屏串扰**：Terminal Portal 一旦挂载即永不卸载（关 Tab 或归档后仍保留 10,000 行 xterm DOM 与活跃 WS PTY 订阅直到永久删除）；相反，Preview Tab 切换即卸载，丢失未保存代码草稿/播放器进度；`scrollToLineReq` 不带 `sessionId`/`previewKey`，分屏同时打开多文件会一起滚动；`SendToSessionMenu` 手算坐标且未挂 `document.body` Portal，缺少 Zoom 补偿。 |
| **P1** | [main.mjs:176-243](../apps/desktop/electron/main.mjs#L176-L243) | **Electron 安全与启动盲区**：8 个 IPC handler 仅 `harbor:notify` 校验了 `event.senderFrame`（`open-path`、`show-item-in-folder` 等 7 个未校验）；缺 `will-navigate` 拦截与主渲染进程 CSP；`ensureDaemonRunning()` 仅探测 TCP 端口而不校验 `/api/health` 身份，且固定优先 `target/release` 易在开发期拉起旧包。 |

---

### 3.3 明确阻碍 Phase 2 与 Phase 3 的结构问题

1. **无统一执行驱动抽象 & Hub/Node 4 重复制**：`NodeRef::{Local, Ssh, RemoteDaemon}` 在后端散落 **~25 处 `match`**；[node.rs](../crates/harbor-daemon/src/node.rs)（1,769 行）将服务端路由、客户端 HTTP/WS 代理、连接池和快照对账混在一起，导致每个 FS/Git 能力在 `routes/`、`RemoteNodeClient`、`NodeRuntime`、`harbor-core` 重复写 4 遍。Phase 2 新增 `sessions tail`、`worktree`、`spawn`、`agent_session_id` 会按 4 倍放大成本。
2. **协议缺 `SessionCapabilities` 且 SSH 语义造假**：前端在 12 个文件 ~30 处硬编码 `node.kind === "ssh"`；后端在 SSH 上让 `GET /git/status` 返回 `200 { repos: [] }`、`file-changes` 返回 `200 empty`、`GET /forwards` 在本地返回 `200 []`，直接违背 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md) 第 3 项要求。
3. **Agent 运行时元数据与 Hook 模型不足以支撑 Phase 2**：
   - [pty.rs:453](../crates/harbor-daemon/src/pty.rs#L453) `ManagedSession` **丢弃了子进程 `child.process_id()`**，直接阻塞 Phase 2 通过 `/proc/<pid>/fd` 追踪 `agent_session_id`。
   - `SessionKind`（`LocalAgentTui | LocalShell | RemoteSshShell | RemoteNodePty`）混杂「执行位置」与「负载类型」，远端会话无法区分 `shell` 与 `agent_cli`。
   - `SessionSummary` 与 SQLite `sessions` 缺 `agent_session_id`、`parent_session_id`、`role`。
   - `AgentHookRequest` 仅接收旧 `SessionState`（无法经 HTTP 上报 `NeedsInput`/`Blocked` 或 `agent_session_id`），且 Node→Hub 缺少发现 `agent_session_id` 后同步回 Hub SQLite 的通道。
   - 缺少只读 HTTP scrollback tail 接口与独立的 Turn 跃迁订阅接口，阻塞 `harbor sessions tail`、`harbor mcp` 与消息信箱 `idle` 安全唤醒。
   - `preset.rs` 硬编码 Claude 的 `curl` hook 串，`pty.rs` 另处硬编码 `agy` 环境变量和主信号源，缺少统一的 `AgentAdapter` 策略对象。
   - `harbor-cli`（302 行单文件）无共享 `HubClient`、不读 `daemon.json`、缺错误解码与超时控制，且 `sessions new` 存在 `--node` 无 `--path` 时被忽略的 Bug（`main.rs:225`）。
4. **前端布局模型强绑 `Project → Session`（阻塞 Phase 2 IM 群聊与草稿/交接）**：
   - [workbenchLayout.ts:4-13](../apps/web/src/utils/workbenchLayout.ts#L4-L13) 的 `WorkbenchTab` 只有 `terminal | preview` 且强制要求 `sessionId`，`reconcileLayoutWithSessions` 会直接删掉非当前项目有效会话的 Tab；`LeftSidebar` 的 `States` 视图只是按状态过滤会话列表。无法承载「跨项目、无需先选 Project 的 IM 式 Chat/Threads/Events 群聊工作台」。
   - `annotationsBySession` 仅在内存中服务于 `PreviewStage`，无法收集终端选区或持久化待编辑的任务草稿（Draft）与人工交接（Handoff）。
5. **浮层状态分散（阻塞 Phase 3 `WebContentsView`）**：9 个弹窗/弹层/菜单分散在 6 个组件的局部 `useState` 中。由于 Electron 原生 `WebContentsView` 浮于 DOM 之上，没有统一的浮层协调信号就无法在菜单/弹窗/拖拽激活时自动避让或隐藏原生视图。
6. **测试金字塔倒置与工具链盲区**：
   - 前端 `utils/`（3,108 LOC）与 `api/`（1,106 LOC）**单元测试为零**（[daemon-profiles.spec.ts:32-47](../tests/e2e/daemon-profiles.spec.ts#L32-L47) 甚至启动 Vite + Chromium 来跑纯 JS URL 校验）；后端 `routes/` 路由与 `harbor-cli` 几乎无集成/单测。
   - [workbench.spec.ts](../tests/e2e/workbench.spec.ts)（1,690 行、353 断言）把 16 个用例绑在同一个可变数据库和工作目录夹具上，包含一条 **445 行 / 104 断言** 的巨型串行测试；E2E 串行执行且每次新起 Vite dev server。
   - 存在 4 套不兼容的 `localStorage`/`sessionStorage` Hub 作用域键方案；`apps/web/vite.config.ts` 与 5,033 行 E2E TS 从未被 `tsc` 检查；CI 未缓存构建、未跑 `remote`/`node`/`electron`/`ime-right-edge` 四套套件、未校验三处 `version` 同步，且 `release.yml` 不跑任何测试。

---

## 4. 目标架构设计方案

### 4.1 总体目标架构

#### 核心心智模型：前端 + 后端两层（Hub 控制面 + 统一 `NodeCore` 执行面）

基于已拍板决策（`1B · 2A · 3B · 4A · 5C`），系统彻底摆脱“Local / Remote Node / SSH 三套平行实现”，收敛为干净的**前端展示层 + 后端两层（`harbor-daemon --mode hub|node`）**：

1. **前端展示层（`apps/web` + `apps/desktop`）**：
   - `Zustand` 驱动的状态层，始终连接 **1 个活跃 Hub**（`PROTOCOL_VERSION = 4`，支持 `DaemonSwitcherPopover` 瘦客户端切换独立远端 Hub）；专注 UI 交互、工作台分屏布局、设备本机字体、xterm 与 CodeMirror 6 渲染。
2. **后端第 1 层 · Hub 控制面（`--mode hub`）**：
   - 唯一控制面真相：SQLite `state.db`（通过事务化迁移完整保留用户既有 Projects/Sessions/Locations 数据）、能力守卫、全局 WS 事件总线、CLI/MCP 与未来 Phase 2 调度入口。
   - **远端节点引导与隧道（`ssh_bootstrap` + `TunnelManager`）**：直接复用 OpenSSH（`~/.ssh/config`、`ProxyJump`、`SSH_AUTH_SOCK`）自动探测/引导远端 `harbor-node` 并拉起控制隧道与 Bearer 鉴权，同时独立管理 `ssh -N -L` 用户端口转发。
   - **薄路由与透明代理（`hub/remote_node`）**：只管定位 `<node, root_path>` 与能力校验，数据面直接流式透传至远端 Node，不再重复转写 FS/Git 业务代码。
3. **后端第 2 层 · 执行面（100% 统一 `NodeCore`）**：
   - **`Local`（进程内 `NodeCore`）**：Hub 进程内直调 `NodeCore`，零网络开销。
   - **`SSH Managed Node`（`NodeRef::SshNode { ssh_host }`，远程主力模式）**：Hub 通过 OpenSSH 自动探测或静默部署同版本静态 `harbor-daemon --mode node --host 127.0.0.1 --port 0 --auth-token-file ...`，经 `ssh -N -L` 本地控制隧道 + Bearer Token 接入。**100% 具备与本机完全一致的编辑、流媒体、Git、搜索、截图、Hook、Tail 与 Hub 重启保活能力，且远端零暴露公网/内网端口**。引导失败（如架构不支持、只读文件系统、`noexec` 或鉴权错误）直接快速失败并给出明确可操作诊断，不维护降级兜底分支。
   - **`Direct Remote Node`（`NodeRef::RemoteNode { endpoint }`）**：可选直连端口模式（Docker 测试、局域网或已预部署节点，同样支持 Bearer Token 校验）。
   - **远端 `NodeCore` 自动退出生存周期（策略 ②）**：由 `ssh_bootstrap` 拉起的远端节点启用 `--idle-shutdown-secs 60`（及可选 `--orphan-timeout-secs 86400` 安全上限）：存在存活 PTY 时断网/笔记本休眠/Hub 重启均保活；当远端活跃 PTY 归零且无 Hub 连接超过 60s 时清理 `daemon.json`/`auth.token` 并干净自退出（亦支持 `POST /node/shutdown` 显式停机）。手动/Docker 启动的 `--mode node` 默认 `0` 常驻不自退。

```mermaid
flowchart TB
    subgraph Client["前端与桌面层 (apps/web + apps/desktop)"]
        Electron["Thin Electron Shell (IPC senderFrame · will-navigate · CSP · local-fonts)"]
        Stores["Zustand Stores (hub · workbench · preview · overlay · draft)"]
        Services["Transport Layer (HubApiClient [AbortSignal] · HubWsClient [v4 + Heartbeat])"]
        Views["解耦视图层 (LeftSidebar · WorkbenchStage [Surface/Tab] · Lazy Preview · RightSidebar)"]
        Engines["命令式引擎隔离层 (TerminalPane [hooks] · CodeMirror 6)"]
        Electron --> Views
        Views --> Stores
        Views --> Engines
        Stores --> Services
    end

    subgraph Contract["唯一协议边界 (crates/harbor-protocol · v4)"]
        PubProto["Public Hub API (SessionCapabilities · SessionFacts · Targeted WS Events)"]
        NodeProto["Internal Hub-Node Wire DTOs (隔离出前端 generated/)"]
        HookProto["Strict Hook / Agent Metadata DTOs"]
    end

    subgraph HubLayer["后端第 1 层 · Hub 控制面 (harbor-daemon --mode hub)"]
        Routes["Thin Axum Routes (resolve_session_target · 能力守卫 · 透传分发)"]
        Store["SQLite Store Worker (专用线程 · user_version 事务迁移 · WAL/FK/索引)"]
        Bootstrap["ssh_bootstrap (自动探测/上传/拉起远端 Node + 控制隧道 + Bearer Token)"]
        HubRemote["hub/remote_node (控制面 Client · 数据面透明 HTTP 透传 · 单条多路复用 Binary WS)"]
        Tunnels["TunnelManager (解耦的 ssh -N -L 端口转发管理器)"]
        Routes --> Store
        Routes --> HubRemote
        Routes --> Bootstrap
        Routes --> Tunnels
    end

    subgraph ExecLayer["后端第 2 层 · 执行面 (100% 统一 NodeCore)"]
        LocalCore["In-Process NodeCore (Local: SafePath · git cat-file --batch · PtyManager · Tail)"]
        RemoteCore["Remote NodeCore (--mode node · Bearer Auth · Idle Auto-Shutdown: 复用同一套 NodeCore)"]
    end

    subgraph CLI["crates/harbor-cli"]
        CliClient["共享 HubClient (daemon.json 发现 + ApiError 解码)"]
        CliCmds["status · projects · sessions(tail/stop/restart) · hook"]
        CliCmds --> CliClient
    end

    Services <--> PubProto
    PubProto <--> Routes
    Routes --> LocalCore
    Bootstrap -. "OpenSSH + musl 静态二进制 (失败直报诊断)" .-> RemoteCore
    HubRemote <-->|"HTTP 透明代理 + 单条多路复用 Binary WS + Bearer Auth"| NodeProto
    NodeProto <--> RemoteCore
    CliClient <--> PubProto
```

---

### 4.2 ADR 0004 三项职责收口细化设计（按 TODO 实施顺序）

#### 第一步：字体完全归前端
1. **后端清理**：删除 `GET /api/fonts` 路由与 `discover_system_fonts`（[routes/mod.rs](../crates/harbor-daemon/src/routes/mod.rs#L50)）。
2. **前端与 Electron 发现链路**：新增 `apps/web/src/utils/localFonts.ts`：
   - **优先通路**：在支持 `window.queryLocalFonts()` 的环境（Electron / Chromium）枚举本机安装字体族，去重并按 Nerd Font → Mono → CJK/UI 排序；Electron 主进程通过 `session.setPermissionRequestHandler` 仅对主窗口源自动允许 `local-fonts` 权限，无干扰弹窗。
   - **回退通路**：浏览器权限被拒或非 Chromium 内核时，利用 `document.fonts.check('12px "..."')` 探测精选跨平台字体候选集，并始终保留手填输入与默认回退栈。
   - **按需触发与范围**：仅在打开 `SettingsModal` 时探测并缓存在客户端内存；同步为 `uiFontFamily` 复用本机字体列表（替代仅有 4 个通用关键字的 `<datalist>`）。
3. **验收基准**：同一客户端连接本地 Hub 与远端 Hub（或切换配置档案），候选字体列表与已选字体完全一致；后端请求日志不再出现 `/api/fonts`。

#### 第二步：按资源刷新与可靠 WS 同步
1. **后端 WS 与事件源修复**：
   - 修复 [routes/ws.rs:64-72](../crates/harbor-daemon/src/routes/ws.rs#L64-L72)：遇到 `RecvError::Lagged(n)` 时**不再退出循环**，记录告警并向该 WS 客户端发送 `WsServerEvent::ResyncRequired`，继续消费后续事件；将 `events_tx` 容量由 256 提升至 1024。
   - 消除 `pty.rs` 1 Hz 广播风暴：区分**语义快照变更**与**高频活动时间戳**。只有 `process` / `turn` / `state` / `exit_code` / `last_turn_outcome` / `turn_id` / `request_id` 发生真实变化时才递增语义广播并推送 `SessionStateChanged`；纯 `activity` 时间戳只随内部状态保存并节流（≥ 5s 或仅在状态切换/显式查询时附带）。
   - 消除重复广播：由路由层/应用服务单一发射 `SessionsChanged`（[pty.rs](../crates/harbor-daemon/src/pty.rs#L402) 不再与 [routes/sessions.rs](../crates/harbor-daemon/src/routes/sessions.rs#L337) 重复发射）；`spawn_resolved_session` 仅在确实新增或更新了 `project_locations` 时才发 `ProjectsChanged`。
2. **前端 `hubStore` 按资源同步协议**：

| 触发信号 | 前端执行动作 | 禁止拉取的无关资源 |
| :--- | :--- | :--- |
| **首次连接 / WS 断线重连 / 切换 Hub / 收到 `resync_required`** | 通过单飞锁（in-flight dedup）执行一次完整同步：`health` + `projects` + `sessions` + `presets` + `runtimeStatus` | 不拉 `fc-list`；`sshHosts` 仅在打开新建弹窗时按需拉取 |
| **`projects_changed`** | 仅调用 `GET /api/projects`（未来可扩展局部 `project_id` 更新） | `sessions`、`presets`、`sshHosts`、`runtimeStatus` |
| **`sessions_changed { project_id }`** | 按 `project_id` 刷新对应项目会话并局部合并进 `sessions`（若影响活会话数再轻刷新 `runtimeStatus`） | `projects`、`presets`、`sshHosts` |
| **`nodes_changed` / `port_forwards_changed`** | 仅刷新 `runtimeStatus`（及受影响 Session 的转发状态版本号） | `projects`、`presets`、`sshHosts`、`sessions` |
| **`session_state_changed` / `session_title_changed`** | 直接按 `facts.generation`/`seq` 原地更新单条 Session，零 HTTP 请求 | 全部 HTTP 接口 |
| **本地发起 CRUD 操作后** | 直接使用响应体更新 Store + 依赖 WS 事件收敛，移除操作后冗余手调 `refreshData()` | — |

3. **验收基准**：A 窗口更换项目图标或置顶，B 窗口即时同步更新，网络抓包中无 `sessions` / `presets` / `ssh/hosts` 无关请求；模拟 WS 断线期间的变更在重连后完整同步；高吞吐输出不再触发事件循环静默死亡。

#### 第三步：由 Daemon 表达 Session 能力 & 升级至干净的 `PROTOCOL_VERSION = 4`
1. **协议断代与结构定义（[crates/harbor-protocol/src/lib.rs](../crates/harbor-protocol/src/lib.rs)，决策 `3B`）**：
   - 将 `PROTOCOL_VERSION` 升至 `4`，WebSocket `Hello`、`/api/health` 与 Hub↔Node 握手均严格校验 `protocol_version == 4`（版本不匹配直接给出清晰升级提示，不维护旧版兼容逻辑）。
   - `SessionSummary` 与 `SessionStateChanged` 改为**必填** `facts: SessionFacts`（直接删除顶层冗余 `state` 与 `exit_code` 双真相）和**必填** `capabilities: SessionCapabilities`，并拆正交 `node: NodeRef`（`Local | SshNode { ssh_host } | RemoteNode { endpoint }`）与 `workload: SessionWorkload`（`Shell | AgentCli`）：
   ```rust
   #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
   #[ts(export)]
   pub struct SessionCapabilities {
       pub fs_list: bool,
       pub fs_read: bool,
       pub fs_write: bool,
       pub fs_raw: bool,
       pub fs_search: bool,
       pub paste_image: bool,
       pub git: bool,
       pub forwards: bool,
   }
   ```
   - **`NodeCore` 全员对齐**：全部会话均运行于 `NodeCore`（`Local` / `SshNode` / `RemoteNode`），因此 `fs_list = fs_read = fs_write = fs_raw = fs_search = paste_image = git = true` 三端完全一致（同时保留 `SessionCapabilities` 作为唯一协议边界，使未来受限/只读节点或沙箱模式无需前端硬编码即可表达能力差异）。
   - **端口转发 `forwards` 与执行节点解耦**：关联了 `ssh_host` 的会话（`SshNode` 及配了转发宿主的 `RemoteNode`）`forwards = true`；纯本机 `Local` 或无 SSH 宿主机的裸 HTTP `RemoteNode` 为 `false`。Wave 1 先建立 `SessionCapabilities`、`501 capability_unsupported` 与前端能力驱动渲染；为裸 HTTP `RemoteNode` 持久化可选独立转发宿主 `forward_ssh_host` 则归入 Wave 2 随 `store/migrations.rs`（`PRAGMA user_version`）与 `ssh/tunnels.rs` 一并落地，避免 Wave 1 引入临时 SQLite 列并保持与 Wave 2（含 Phase 2 网络层扩展）的演进路径一致。
2. **后端校验与错误码收敛**：
   - 在路由守卫统一校验 `require_capability(&session, Cap::Forwards)` 等，不支持时**统一返回 `StatusCode::NOT_IMPLEMENTED (501)` + `ApiError { code: "capability_unsupported", message }`**。
   - **彻底移除假空返回**：删除旧 SSH 在 `GET /git/status` 返回 `200 { repos: [] }`、`GET /git/file-changes` 返回 `200 empty` 与本地 `GET /forwards` 返回 `200 []` 的伪装；对 `SshNode` 远程会话，Git 与文件能力全量真实可用，而“受支持目录中有 0 个仓库（`200 { repos: [] }`）”与“不支持的能力（`501`）”在语义上彻底清晰分离。
3. **前端接入**：清除分布在 12 个文件 ~30 处的 `node.kind === "ssh"` 硬编码判断与旧版协议猜错回退，全量直接读取 `session.capabilities` 渲染按钮、禁用态与提示。

---

### 4.3 Rust 后端架构重构（`harbor-daemon` + `harbor-core` + `harbor-cli`）

#### 1. 后端两层清晰化：`NodeCore` 共享执行核 + Node 鉴权 + SSH 自动引导
- **提炼共享执行核 `node_core/`**：
  - 将执行逻辑（PTY 托管、`SafePath` 文件读写/流式 `Range`/截图落盘、`ripgrep` 搜索、多仓 Git 状态/Diff/操作、Scrollback Tail）收拢为独立的 `NodeCore` 服务层。
  - `NodeRef::Local` 在 Hub 进程内**直调 `NodeCore`**；`--mode node`（`node/server.rs`）只是把**同一套 `NodeCore`** 暴露为 `/node/*` HTTP + Binary WS 接口，彻底消灭 Local 与 Node 的两套代码漂移。
- **Node 鉴权、服务端封装与闲置自退出（`node/server.rs`，决策 `4A` + 策略 `②`）**：
  - `harbor-daemon --mode node` 新增 `--auth-token` / `--auth-token-file`（支持 `0600` 文件避免进进程参数泄漏），未显式禁用鉴权时对外接口统一校验 `Authorization: Bearer <token>`（WS 握手同校验），确保内网与共享机部署安全。
  - **自动退出生存周期**：追踪 `active_hub_connections: AtomicUsize` 与 `last_active_at: AtomicU64`。`ssh_bootstrap` 拉起远端节点时传入 `--idle-shutdown-secs 60`（及可选 `--orphan-timeout-secs 86400`）：只要仍有存活 PTY，网络抖动或 Hub 重启均保持运行；一旦 `live_sessions == 0 && active_hub_connections == 0` 超过 60s，清理 `daemon.json` 与 `auth.token` 后干净自退出（亦暴露 `POST /node/shutdown` 供显式立即停机）。手动/Docker 模式默认 `0`（常驻）。
- **拆分 1,769 行 [node.rs](../crates/harbor-daemon/src/node.rs) 为 Hub 远端代理模块（`hub/remote_node/`）**：
  - `hub/remote_node/proxy.rs`（**数据面透明 HTTP 透传**）：Hub 路由校验完会话与 `SessionCapabilities` 后，自动注入 Bearer Token 将 `/fs/*` 与 `/git/*`（含 `Range` 流式媒体）**直接流式透传**到远端 `/node/*`，透传原始 HTTP 状态码与 `ApiError` JSON（不再压扁成 `502`，取消 300s 流式总超时），彻底砍掉当前 `node.rs` 中 20+ 个手写 JSON 反序列化/再序列化包装方法。
  - `hub/remote_node/client.rs`（**控制面 + 单条多路复用 Binary WS**）：只保留强类型控制面调用（spawn/stop/list/snapshots/hooks/tail），并将 Hub↔Node 的 WS 合并为**每个 Remote Node 1 条多路复用连接**（复用 `[1B type][16B UUID][payload]` 二进制帧与控制事件，消除当前“每开一个标签页新起一条 WS”的碎片化设计），补齐 Ping/Pong 心跳与指数退避重连，输入改用有界队列。
  - `hub/remote_node/manager.rs`：连接池与会话路由表，Hub 启动时从 SQLite 预热 `session_routes`（消灭 Hub 重启空窗），`collect_all_sessions` 并发 `join_all` 拉取多节点会话。
  - `hub/remote_node/snapshots.rs`：独立托管已充分单测的 `NodeSnapshots` 代次/序列对账逻辑。
- **SSH 自动引导远端 Node（`hub/ssh_bootstrap.rs` + `ssh/`，决策 `5C + A2`）**：
  - **幂等探测与拉起（`ssh_bootstrap.rs`）**：通过标准 OpenSSH（`ControlMaster` 复用 `~/.ssh/config`）在远端执行轻量探测：
    1. 若 `~/.harbor/node/v<ver>/daemon.json` 指向的同版本健康节点已存活，直接读取其 `0600` token 与端口并建立 `ssh -N -L` 本地控制隧道（保证 Hub 重启不中断远端运行中的 Agent 会话）；
    2. 否则解析可用 `harbor-node` 二进制（优先远端同版本 → 本地同构或本地缓存 `~/.local/share/harbor/node-bins/` 的静态 `musl` `<os>-<arch>` 二进制经 `ssh` stdin 原子流式写入 `~/.harbor/node/v<ver>/harbor-daemon` → 可选 SHA256 校验的 Release 下载），以 `nohup`/`setsid` 脱离终端后台启动 `--mode node --host 127.0.0.1 --port 0 --auth-token-file ... --idle-shutdown-secs 60`，然后经控制隧道接入 `RemoteNodeClient`。
    3. 引导失败（架构不支持、只读、`noexec`、认证失败）时**直接快速失败**并返回结构化诊断信息（不保留 `SshShell` 降级路径）。
  - **彻底精简 `ssh/` 与解耦 `forwards`**：删除 `SshWorkspaceFs`、`russh-sftp` 依赖及 `pty.rs` 中的 `RemoteSshShell` 逻辑；[ssh.rs](../crates/harbor-daemon/src/ssh.rs) 仅保留 OpenSSH `ControlMaster` 辅助函数与拆出的 `tunnels.rs`（`TunnelManager`，按 `(ssh_host, root_path)` 管理端口转发）。同时通过 `store/migrations.rs` 为裸 HTTP `RemoteDaemon` 增加可选独立 `forward_ssh_host` 持久化关联，由 `SessionCapabilities` 与 `routes/forwards.rs` 共同读取，使端口转发与执行节点完全正交解耦。
- **消除 `resolve_session_summary` 性能炸弹**：
  - 拆分为轻量 `resolve_session_target(id)`（只查本地 `PtyManager` 或 Hub SQLite + 内存路由表，**0 次全网 HTTP 轮询、0 次 `discover_project_repos`**）供所有 `fs/*`、`git/*`、`forwards/*` 使用。
  - `hydrate_session` 仅在建会话或显式刷新时探测仓库，避免每次普通目录文件读取都重跑目录探测或远程 `/node/discover`。

#### 2. SQLite 存储层重建（`store/` 模块）
- 将 SQLite 持久化逻辑从 1,321 行的 [state.rs](../crates/harbor-daemon/src/state.rs) 剥离至 `store/{mod.rs, migrations.rs, projects.rs, sessions.rs}`。
- **专用 DB Worker（彻底退出 Tokio 异步线程）**：采用单线程 `std::thread` 持有 `rusqlite::Connection`（`mpsc` 命令 + `oneshot` 返回），既完全消除 Tokio 阻塞与 `Arc<Mutex<Connection>>` 跨锁风险（如 `on_exit` 持 `meta` 锁写盘），又天然串行化事务写入。
- **SQLite 工程规范补齐**：
  - 开启 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`。
  - 补充外键与关键索引：`idx_sessions_project_id`、`idx_project_locations_project_id`。
  - 使用 `PRAGMA user_version` + **事务化顺序迁移表**替代现有无事务的 `PRAGMA table_info` 嗅探，为 Phase 2 新增表（`messages`、`tasks`、`drafts`）与 Phase 3 `channels` 铺平升级道路。
  - 修正 `list_projects` N+1 查询为 2 条查询内存聚合。

#### 3. PTY、状态机与 Phase 2 结构预埋
- **保留关键进程元数据**：`ManagedSession` 在 spawn 后立即捕获并保存 `child_pid: Option<u32>`，供 Phase 2 `/proc/<pid>/fd` 或进程树探测使用。
- **只读 Scrollback Tail API**：`PtyManager` 暴露 `read_scrollback_tail(id, max_bytes)`（支持 ANSI 原文或去转义纯文本），经 `/api/sessions/{id}/tail`（及 `/node/sessions/{id}/tail`）统一暴露，供 Phase 2 `harbor sessions tail` 与 `harbor mcp` 使用。
- **正交化负载与执行位置（协议 v4 干净重构）**：删除混杂位置与类型的旧 `SessionKind`，在 `SessionSummary` 明确拆分正交字段 `node: NodeRef` + `workload: SessionWorkload`（`Shell | AgentCli`），并预留可选元字段 `agent_session_id` / `parent_session_id` / `role`；`AgentHookRequest` 直接升级为要求 `generation` 与结构化 `TurnState`（同时移除缺 `generation` 的旧兼容分支，支持直接上报 `NeedsInput` / `Blocked`）。
- **统一 `AgentAdapter` 描述符**：收拢目前分散在 `harbor-core/src/preset.rs`（`curl` 串）与 `pty.rs`（`AGY_CLI_OSC7501=on`、主 `TurnSource` 判断）的供应商策略。
- **状态机与可靠性加固**：
  - 将 `in_alt_screen` 检测并入 `vte` 状态机回调，修复跨 `read()` 块切割遗漏转义序列的隐患。
  - `write_input` 改为 per-session 异步写入通道，不再在 Tokio WS 任务线程持有阻塞 `std::sync::Mutex<Writer>`。
  - `PtyManager` 保存 `idle_watchdog` 任务句柄并在 `shutdown` 时干净中止；新增内部 `TurnTransition` 事件流供 Phase 2 邮箱唤醒器消费。

#### 4. `harbor-core` 与 `harbor-cli` 加固
- **安全路径抽象（`harbor-core/src/path.rs`）**：统一使用基于目录句柄（`cap_primitives`）和 `canonicalize` 的路径守卫，覆盖 `list_dir` / `read_file` / `write_file` / `open_raw_file` / `git`，替代目前 4 处各自实现的词法校验。
- **`git.rs`（1,605 行）拆包与性能优化**：拆为 `git/{mod.rs, runner.rs, status.rs, diff.rs, actions.rs}`：
  - `runner.rs`：所有 `git` 命令强制 `kill_on_drop(true)`、可配置超时与受限内存读取（读取对象达上限即停止读取 pipe，避免先 OOM 再截断）。
  - `get_structured_diff`：改用单次 `git cat-file --batch` 批量读取变更前后对象，取代最多 80 次串行 `git show` fork。
  - `discard_repo_file(untracked=true)`：执行删除前先经 `git ls-files --others --exclude-standard -- <path>` 验证确为未跟踪文件。
- **`search.rs` & `ssh/` 修复**：`search.rs` 回退遍历迁入 `spawn_blocking` 并为 `rg` 补 `kill_on_drop` + 超时；`tunnels.rs` 用结构化 `(ssh_host, root_path)` 替代 `split_once(':')`、用本地监听探测取代 `250ms` 硬编码等待，同时彻底移除 `sftp_pool` 与 `SshWorkspaceFs`。
- **`harbor-cli` 模块化**：拆出 `client.rs`（自动发现 `$XDG_DATA_HOME/harbor/daemon.json`、统一 `ApiError` 解析与超时），修复 `sessions new` 漏传 `--node` 的 Bug，补齐 `sessions stop/restart/paste`，让后续 `hook --ingest`、`msg`、`spawn`、`mcp` 直接复用同一客户端内核。

---

### 4.4 前端与桌面端架构重构（React 19 + Zustand + Thin Electron）

#### 1. API 与持久化底座拆解（`apps/web/src/api/` & `utils/storage.ts`）
- 拆分 909 行 [client.ts](../apps/web/src/api/client.ts) 为 4 个单职责文件：
  - `api/desktopBridge.ts`：纯 Electron preload 封装（仅依赖 `__HARBOR_DESKTOP__`）。
  - `api/hubProfiles.ts`：Hub profile 管理与唯一规范化的 `hubScopeKey(profile)`（消除 4 套混用的作用域写法，避免 `""` 与 `http://127.0.0.1:4747` 互相冲突或隔离错乱）。
  - `api/hubClient.ts`：可实例化 `HubApiClient`，全量 35+ 接口统一支持 `AbortSignal` 与超时，移除 `pasteSessionImage` 重复错误解析，补全 DTO 类型注解。
  - `api/hubWs.ts`：`HubWsClient` 实例（支持 Ping/Pong 保活、指数退避重连、收到 `resync_required` 触发全量重对账、非 `OPEN` 状态输入缓冲/告警）。
- 新增 `apps/web/src/utils/storage.ts`：统一管理所有客户端持久化键的读写、版本迁移与清理（如删除 Project 时连带清理 `collapsedProjects`、layout 与 scroll 缓存）。
- **协议 v4 干净接入与 SSH 引导 UX**：删除所有 v3 协议降级猜错逻辑；当连接旧版 Hub 时在 `hubStore` 给出清晰的协议版本不匹配提示；在新建 SSH 会话时呈现远端 Node 自动引导阶段状态（探测 / 传输 / 启动 / 就绪）及清晰可操作的引导失败诊断（无降级兜底分支）。

#### 2. 状态管理分层（基于轻量 `zustand` 解耦 `App.tsx`）
引入 `zustand`（~3 KB，无需多层 React Context Provider，支持组件外由 `HubWsClient` 直接更新状态，配合细粒度 selector 恢复组件级隔离）：

| Store | 持有状态与职责 | 解决的架构痛点 / Phase 2–3 支撑 |
| :--- | :--- | :--- |
| **`hubStore`** | `health`, `wsConnected`, `projects`, `sessions`, `presets`, `sshHosts`, `runtimeStatus` 及按资源刷新方法 | 彻底把服务端缓存与 WS 同步逻辑搬出 `App.tsx`；消除 `memo` 失效与重连三连并发请求 |
| **`workbenchStore`** | 顶级 `activeSurface`（`project` \| `global`）、泛化 `WorkbenchTab`、各 Surface 分屏布局树、焦点与折叠态 | **解除 Phase 2 阻塞**：允许全局 IM 式 `States`（Chat/Threads/Events）在不选 Project、不依赖 `sessionId` 的情况下独立占用主舞台或并排分屏 |
| **`previewStore`** | 以 `previewKey` 为唯一真源的文档缓存、`viewMeta`、`scrollTop`、未保存编辑 `draftContent`、并发 `AbortController`、定向 `scrollToLineTarget { sessionId, previewKey, line, seq }` | 消灭 `SessionPreviewState` 双真源与 12-Tab 驱逐 Bug；切换 Preview Tab 不丢未保存代码草稿；修复多文件分屏误滚动 |
| **`overlayStore`** | 集中管理全局 Modals（Settings / CommandPalette / QuickOpen / CreateProject / NewSession）、Popovers（Daemon / Nodes / Run）、全局右键菜单与拖拽态 | 消除 6 个组件分散的布尔状态；对外提供统一 `hasBlockingOverlay` 订阅，**为 Phase 3 `WebContentsView` 自动避让提供单一开关** |
| **`draftStore`** | 替代散落内存中的 `annotationsBySession`，统一收集来自文件/Diff/终端选区的带来源片段与批注（Phase 1 保持即时 `To TUI`） | **无缝承接 Phase 2 任务草稿箱与 Handoff 交接** |
| **`appearanceStore`** | 外观配置、Zoom、本地字体发现缓存与 CSS Variable 应用 | 完全设备本地化，切换 Hub 零干扰 |

- **泛化 `WorkbenchTab` 模型草案**（保持既有 `terminal` / `preview` 本地存储无缝迁移）：
  ```ts
  export type WorkbenchTab =
    | { id: string; kind: "terminal"; sessionId: string; isPreview?: boolean }
    | { id: string; kind: "preview"; sessionId: string; previewKey: string; descriptor: PreviewDescriptor; isPreview?: boolean }
    | { id: string; kind: "surface"; surfaceId: string; title: string; isPreview?: boolean }; // Phase 2 Chat/Events & Phase 3 Browser
  ```

#### 3. 巨型组件拆解与关键生命周期修复
1. **`App.tsx`（2,367 → <250 行）**：仅保留顶部壳体装配（Topbar、ActivityRail、三栏 Resizer、Statusbar、全局快捷键分发与 Overlay 容器）。
2. **`WorkbenchStage`（1,437 → ~350 行）**：拆出 `SplitTree.tsx`、`PaneView.tsx`、`PaneTabBar.tsx`、`EmptyWorkbench.tsx`。
   - **修复 Terminal Portal 内存与 WS 泄漏**：关闭工作台终端 Tab 时仅取消浏览器视图级订阅并按小容量 LRU（如保留最近 2 个后台快速切回的隐藏终端，或归档/关 Tab 超过窗口即卸载 DOM）回收 xterm 实例（注意：Daemon 侧 PTY 与 2 MiB 回放缓冲区依然完整保活，重新打开 Tab 秒级重放恢复，完全符合 ADR 0001）。
3. **`TerminalPane`（1,043 行）**：将 405 行巨型 `useEffect` 拆分为专注 hooks：`useTerminalLifecycle`、`useTerminalLinks`、`useTerminalSearch`、`useTerminalSizing`；保持经过验证的 `terminalIme.ts`、`terminalFit.ts`、`webglPool.ts` 行为零回归。
4. **`PreviewStage`（1,232 行）**：拆分为 `PreviewHeaderActions`、`PreviewBodyRouter`、`ReviewAnnotationPanel`：
   - **删除 ~200 行旧 raw-DOM diff fallback** 与死 props；
   - **合并 `SendToSessionMenu` 到 `ViewportContextMenu`**：统一 Portal 至 `document.body` 并继承 CSS zoom/视口边界折叠；
   - **React.lazy 按需懒加载**：将 `CodeMirrorDocumentView`、`CodeMirrorDiffView`、`MarkdownView`、`MediaPreview` 拆为动态 chunk。
5. **`RightSidebar`（1,255 行）& `LeftSidebar`（1,023 行）**：
   - `RightSidebar` 拆为 `FileTreePanel.tsx`、`GitPanel.tsx`（全量改读 `capabilities` 并限制缓存 LRU 容量）、`TodoPanel.tsx`（补齐 `AbortController` 与依赖修复）。
   - `LeftSidebar` 拆为 `ProjectsTree.tsx`、`StatesView.tsx`、`ArchivedView.tsx`，为 Phase 2 将 `StatesView` 升级为跨项目 IM 会话视图留出干净边界。

#### 4. 包体优化、依赖与补丁治理、CSS 与 Electron 加固
- **首屏 JS 减重 >50%（2.52 MB → <1.1 MB）**：
  - [markdown.ts](../apps/web/src/utils/markdown.ts) 改为 `highlight.js/lib/core` 并按需注册常用语言（或复用 Lezer），再配合 `PreviewStage` 懒加载，将 `markdown`（1.08 MB）与 `codemirror`（380 KB）移出首屏 `modulepreload`。
- **精确锁版本与防静默失效**：
  - [apps/web/package.json](../apps/web/package.json) 将 `@xterm/xterm` 锁定为 `"6.0.0"`、`@codemirror/merge` 锁定为 `"6.13.0"`（与 `pnpm-workspace.yaml` 补丁精确匹配）。
  - [vite.config.ts](../apps/web/vite.config.ts#L11-L24) 中 `fixXtermRequestModePlugin` 在生产构建正则未命中时直接 `this.error(...)` 抛错中断构建，防止升级或打包悄然失效。
  - `@codemirror/merge` 补丁当前解决的 3 个问题（`.cm-inlineFragment`、放开 `syntaxHighlightDeletionsMaxLength`、异步语法加载后重建 `DeletionWidgets`）均有真实需求且含上游 Bug，本轮保留补丁并在单测中显式覆盖，待上游发版修复后再移除。
- **CSS 治理**：删除 ~14 条废选择器与重复定义，收敛 3 套冲突 accent 色至 `tokens.css`，引入 `@layer tokens, base, layout, components, overrides` 防止跨文件层叠冲突。
- **Electron 桌面壳加固（[main.mjs](../apps/desktop/electron/main.mjs)）**：
  - 所有 8 个 `ipcMain` handler 统一校验 `assertMainFrame(event)`（`event.senderFrame === mainWindow.webContents.mainFrame`）；
  - 添加 `will-navigate` 拦截阻止未授权主窗口跳转，配置主窗口 CSP；
  - `ensureDaemonRunning()` 改为探测 `/api/health` 并校验 `protocol_version` 与运行身份，记录启动异常日志；明确区分 dev 与 release 二进制路径，不再依赖 fragile symlink。

---

### 4.5 构建、类型生成与测试金字塔重建

1. **`ts-rs` 单一数据源收口**：
   - 修复 [export_ts.rs](../crates/harbor-protocol/src/bin/export_ts.rs)：先导出到临时目录，校验并**清空替换** `apps/web/src/generated/`，彻底消灭孤儿 `.ts` 文件；
   - 按模块区分公共前端 DTO 与内部 Hub↔Node DTO（不向前台导出无用内部结构）；
   - CI 改用 `git status --porcelain -- apps/web/src/generated` 验证零漂移。
2. **补齐测试金字塔**：
   - **新增前端单元测试（Vitest）**：直接覆盖 `workbenchLayout.ts`、`previewStore`、`hubStore`（按资源刷新/竞态/重连）、`sessionStatus.ts`、`shortcuts.ts`、`appearance.ts`、`sshTarget.ts`、`localFonts.ts`；将 [daemon-profiles.spec.ts](../tests/e2e/daemon-profiles.spec.ts) 中的纯函数 eval 迁至 Vitest。
   - **新增 Rust 路由集成测试（`tower::ServiceExt`）**：覆盖 `routes/{sessions,fs,git,forwards,ws}` 的 `SessionCapabilities` 校验（501 vs 200 空仓）、WS `Lagged → ResyncRequired`、SQLite 迁移幂等性、`git cat-file --batch` 及 `harbor-cli`。
   - **拆解 E2E 巨无霸**：将 1,690 行的 [workbench.spec.ts](../tests/e2e/workbench.spec.ts) 按领域拆为独立、各自拥有隔离临时目录和 DB 的小 spec（Layout/Split、Preview/Editor、Git、Terminal/Links、Sidebar/States），消除 445 行超级测试与跨用例共享状态污染。
   - **TypeScript 全仓体检**：将 `apps/web/vite.config.ts` 与 `tests/e2e/**/*.ts` 纳入 `tsc --noEmit` 检查，消除 `apps/web/package.json` 重复跑两次 `tsc` 的开销。
3. **CI / 发布脚本 / 跨平台静态 Node 二进制**：
   - `.github/workflows/ci.yml`：补齐 Cargo/pnpm/Playwright 缓存、`cargo fmt --check`、Vitest、`remote`（覆盖 SSH 自动引导 `harbor-node` 全能力、Hub 重启保活、闲置自退出及引导失败诊断）/ `node` / `electron` / `ime-right-edge` 套件与失败截图/trace 上传；调整 `daemon-profiles.spec.ts` 为校验 `PROTOCOL_VERSION = 4` 不匹配拒绝提示。
   - `.github/workflows/release.yml`：补齐发布前检查与三端 `version`（`Cargo.toml`、`apps/web`、`apps/desktop`）一致性校验；增补 Linux 全静态 `musl`（`x86_64-unknown-linux-musl`，按需含 `aarch64-unknown-linux-musl`）`harbor-daemon` 构建产物，彻底解决 macOS 桌面或新发行版 Linux 自动上传部署至不同 glibc 版本远端开发机时的兼容问题。
   - [install-desktop-linux.sh](../scripts/install-desktop-linux.sh)：修复 `electron --class=Harbor` 与 `StartupWMClass=harbor` 大小写不一致问题、移除开发者个人 `$HOME` 硬编码路径、对 `Exec` 路径加引号。
   - `.gitignore` 与工作区清理：将 `.agents/`、`.claude/` 加入 `.gitignore`；清理 `.claude/worktrees/`（7.9 GB）与陈旧 `artifacts/` 临时运行目录。

---

## 5. 分波次（Wave 0–5）渐进式实施路线图

每个 Wave 保持可独立合入、可回滚、每波完成均跑通 `just check` + 新增单测 + 相关 Playwright E2E，杜绝“长期拉分支大重写”或“半套迁移”。**兼容与验收边界**：自 Wave 0 起不再维护旧线协议的向后兼容测试，也不要求跨 Wave 的新旧版本混连矩阵（例如不要求 Wave 1 Web 连 Wave 0 Hub，也不要求 Wave 3 Hub 配 Wave 2 Node），每个 Wave 仅验证由当前源码构建的整套组件（外加少量模拟响应测试版本不匹配提示 UI）；旧实现回退（如 `SessionSummary.state/exit_code`）在 Wave 1 切换 `PROTOCOL_VERSION = 4` 时同步清理；用户既有的本地 SQLite 项目与会话数据迁移保留要求始终不变。

| Wave | 主题 | 核心变更范围 | 前置依赖 | 退出验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 0** | **安全网与工程基建** | ① 接入 Vitest，为现有纯逻辑（`workbenchLayout` / `previewState` / `sessionStatus` / `sshTarget` / `shortcuts`）写行为锁定单测；② 修复 `export_ts.rs` 清空替换与 CI 漂移检查；③ 锁定 `@xterm/xterm` / `@codemirror/merge` 版本并使 Vite 插件报错失败；④ Electron `senderFrame` / `will-navigate` / CSP 加固；⑤ `.gitignore` 补齐与 `tsc` 覆盖 E2E/Vite | 无 | `just check`、Vitest 首批锁定测试、`electron.spec.ts` 全绿 |
| **Wave 1** | **ADR 0004 三步收口 + 协议 v4 + WS 可靠性**（严格按 TODO 顺序 1→2→3） | ① `localFonts.ts` + Electron `local-fonts` 权限 + 删除 `/api/fonts`；② 修复 `ws.rs` `Lagged -> ResyncRequired` + 消 `pty.rs` 1 Hz 广播风暴 + 统一 WS 就绪握手 + 消远端/本地生命周期双广播 + 前端单飞按资源刷新；③ 升至 `PROTOCOL_VERSION = 4`（删 `SessionSummary.state/exit_code`、加必填 `facts` & `SessionCapabilities`）+ 后端统一 501 校验（彻底移除 `200 []` 假返回）+ 前端删 ~30 处 `node.kind === "ssh"` 与 v3 兼容分支 | Wave 0 | 满足 TODO 第 4 关全部 3 条 ADR 0004 验收用例；`web` + `remote` + `node` + `electron` E2E 全绿 |
| **Wave 2** | **后端两层重构 + SSH 自动引导 Node**（`NodeCore` · 透明代理 · Bearer 鉴权 · 闲置自退 · 删除 SFTP） | ① 提炼 `NodeCore` 让 `Local` 与 `node/server.rs` 共享执行核，给 `--mode node` 加 Bearer Token 鉴权（`4A`）及 `--idle-shutdown-secs` / `POST /node/shutdown` 闲置自退出（策略 `②`）；② 拆 `node.rs` 为 `hub/remote_node/{proxy,client,manager,snapshots}`：数据面透明 HTTP 透传（透传原始状态码、去 300s 总超时），Hub↔Node 合并为单条多路复用 Binary WS + 心跳/退避，启动预热 `session_routes`；③ 实现 `ssh_bootstrap` 自动探测/上传（同构 + 本地缓存 `musl`）/拉起远端 `harbor-node` + 控制隧道（`5C + A2`），彻底删除 `russh-sftp` / `SshWorkspaceFs` / `RemoteSshShell`，保留 `tunnels.rs` 并落地 HTTP Node 可选独立转发宿主 `forward_ssh_host` 完成 `forwards` 与执行节点彻底解耦；④ 拆轻量 `resolve_session_target` + 独立 SQLite Worker 线程（`user_version` 事务迁移保留现有用户 DB 数据）+ 拆 `git.rs`（`cat-file --batch` + `kill_on_drop`）+ 统一 `SafePath` | Wave 1 | 新增后端 `routes/*`、`ssh_bootstrap` 与 HTTP Node 挂 SSH 转发集成测试通过；`remote-ssh` E2E 通过自动引导解锁全部文件/编辑/Git/搜索/媒体/转发能力、验证 Hub 重启保活及闲置自退出；`node` E2E 通过 Bearer 鉴权校验 |
| **Wave 3** | **Phase 2 后端结构位与 `harbor-cli` 重构** | ① `ManagedSession` 保存 `child_pid` + 暴露只读 scrollback tail API；② 统一 `AgentAdapter` 描述符 + 正交 `SessionWorkload` + 预留 `agent_session_id`/`parent_session_id`/`role` + 严格化 `AgentHookRequest`（要求 `generation` + `TurnState`）+ 独立 `TurnTransition` 事件流；③ `vte` 接管 alt-screen 检测 + 异步 PTY writer；④ `harbor-cli` 抽 `HubClient`（读 `daemon.json`）+ 补单测与 `stop/restart/paste` | Wave 2 | Rust 单测与 CLI 测试全绿；`claude-stop-workbench` 与 `session-status-workbench` 回归全绿 |
| **Wave 4** | **前端状态与工作台模型重建** | ① 拆 `api/{desktopBridge,hubProfiles,hubClient,hubWs}.ts`（全量 `AbortSignal`）+ 统一 `storage.ts`；② 引入 Zustand（`hubStore`、`workbenchStore`、`previewStore`、`overlayStore`、`draftStore`、`appearanceStore`），将 `App.tsx` 瘦身至 <250 行；③ 泛化 `WorkbenchTab`（`terminal \| preview \| surface`）与 `activeSurface`；④ 消除 `SessionPreviewState` 双真源与 12-Tab 截断 Bug；⑤ 修复 Terminal Portal 泄漏与 `scrollToLineReq` 误滚动 | Wave 1 + Wave 0 | Store 单元测试全绿；单步状态更新不再击穿全树重渲染；全部 35 项 E2E 基线通过 |
| **Wave 5** | **组件拆解、包体瘦身、测试/CI/发布收官** | ① 拆 `WorkbenchStage` / `TerminalPane` / `PreviewStage`（删旧 raw-DOM diff、统一 `ViewportContextMenu`） / `RightSidebar` / `LeftSidebar`；② `highlight.js/lib/core` + 预览器 `React.lazy` 将首屏 JS 降至 <1.1 MB；③ CSS `@layer` 与死规则清理；④ 拆分 `workbench.spec.ts` 消除共享状态与 445 行超级测试；⑤ CI 补全套 E2E、`release.yml` 补 Linux `musl` 静态 Node 二进制、`install-desktop-linux.sh` 修复；⑥ 同步 `architecture.md`/`roadmap.md`/`protocol.md`/`HANDOFF.md`/`ADR 0003 & 0005`/`TODO.md` | Wave 2 + Wave 3 + Wave 4 | **第 4 关退出条件核对**：`just check` + Vitest + 全 5 套 E2E + `capture:ui` 视觉画廊 + 物理桌面 IME/日常使用复核全绿；`russh-sftp` 与 v3 兼容代码清零，正式解锁 Phase 2 |

### 第 4 关退出条件核对清单
- [ ] **前后基线对照**：重构前后用同一套 Web / Electron / Docker SSH / Docker Node / IME E2E 跑通，并保留前后对比与 `capture:ui` 视觉校验。
- [ ] **真实日常使用复核**：Linux 物理桌面核对 Fcitx 5 IME、多仓 Git Diff、代码编辑/批注投递、SSH 自动引导远端 Node 与跨 Hub 切换。
- [ ] **无半套迁移与遗留旧路**：`/api/fonts`、`russh-sftp`/`SshWorkspaceFs`/`RemoteSshShell`、`PROTOCOL_VERSION = 3` 兼容垫片、`SessionPreviewState` 旧字段、`PreviewStage` 旧 DOM diff、重复 `node.rs` 路由、废弃 CSS 选择器全部清零；Linux `musl` 静态 Node 产物与 `--idle-shutdown-secs` 自退出机制验证通过。
- [ ] **文档与交接同步**：更新 [architecture.md](architecture.md)、[roadmap.md](roadmap.md)、[protocol.md](protocol.md)、[HANDOFF.md](HANDOFF.md)、[ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)、新增 `ADR 0005` 并勾选 [TODO.md](../TODO.md#L162-L175) 第 4 关与 ADR 0004 三项任务。

---

## 6. 已定稿决策记录（全部确认，可启动 Wave 0）

| 决策项 | 最终选定方案 | 核心架构收益与界限意义 |
| :--- | :--- | :--- |
| **1. 总体重构策略** | **1B · 架构级重构（Wave 0–5）** | 保留 Rust + React 19 + Thin Electron 优势底座，彻底收口两层后端与前端状态分层 |
| **2. 前端状态管理** | **2A · `zustand`** | ~3 KB 轻量外置 Store，与 `HubWsClient`/xterm/CodeMirror 天然适配，彻底消灭 `App.tsx` props 传递 |
| **3. 协议兼容策略** | **3B · 升至 `PROTOCOL_VERSION = 4` 不向后兼容** | 删干净冗余 `state/exit_code`、旧 `SessionKind`、缺 `generation` Hook 与全部 v3 兼容垫片（SQLite 用户项目/会话数据仍自动保留迁移） |
| **4. Remote Node 鉴权** | **4A · Wave 2 随拆包落地 Bearer Token** | `--auth-token` / `--auth-token-file` 堵住 `/node/*` 未鉴权任意路径暴露风险，为自动引导提供安全底座 |
| **5. 远端架构收敛** | **5C · SSH 自动引导 `harbor-node`（类似 Remote-SSH）** | **不侵入任何 Agent CLI/TUI**，统一收敛到一套 `NodeCore`，彻底移除 `russh-sftp`/`SshWorkspaceFs` |
| **6. 受限主机策略** | **A2 · 不保留 `SshShell` 兜底，引导失败直接报错** | 彻底消除 `RemoteSshShell` 特判分支，`Local ≡ SshNode ≡ RemoteNode` 100% 统一在 `NodeCore` 之下 |
| **7. 跨平台二进制策略** | **B · Linux 静态 `musl` 三步解析链** | `x86_64-unknown-linux-musl`（按需含 `aarch64-unknown-linux-musl`）：远端同版本复用 → 本地同构/本地缓存 `~/.local/share/harbor/node-bins/` 流式上传 → 可选 SHA256 Release 下载 |
| **8. 远端 Node 退出策略** | **策略 ② · 闲置自退出（`--idle-shutdown-secs 60`）** | 存活 PTY 期间断网/休眠/Hub 重启均保活；`live_sessions == 0` 且无 Hub 连接超 60s 清理 `daemon.json`/`auth.token` 后自退出，另配 `--orphan-timeout-secs` 上限与 `POST /node/shutdown`；手动常驻模式默认 `0` |
