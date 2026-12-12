# Harbor 产品需求清单与多机演进路线图（Roadmap）

本文档记录 Harbor 自 `v0.1.0` MVP 起的三阶段产品需求清单，以及支撑无缝多机、零侵入 Agent 中枢、Swarm 协同的核心领域映射模型。

---

## 1. 产品定位与三条架构红线

**定位**：面向 Linux 与 macOS 的 **Agent-First ADE（Agent Development Environment）**，以独立常驻 Rust 守护进程 `harbor-daemon` 为中枢，在不侵入改造外部 TUI Agent CLI（`claude`、`codex`、`agy` 等）源码的前提下，提供高集成度的多仓库、多机器工作台与协同调度能力。

为确保各阶段平滑演进、避免推翻重构，始终守住以下三条工程红线：

1. **状态唯一真相在 Daemon**：`Project`、`Session`（含 `<node_ref, root_path>`、持久化记录与未来的 `parent_session_id`、`role`）及状态机全部由 `harbor-daemon` 持有与路由；前端只是轻量交互投影，关闭或刷新页面绝不中断运行中的任务。
2. **能力双暴露（HTTP/WS + CLI/MCP）**：核心操作（建会话/停用/重启、读写预览、发 Bracketed Paste、发消息）一律先做进 `harbor-daemon` API，使后续 `harbor` CLI 与 MCP Server 可以零重复逻辑直接封装调用。
3. **Electron 保持极薄**：仅承担原生系统目录弹窗、原生通知与（Phase 3）`WebContentsView` 内置浏览器，其余能力 100% 走本地 HTTP + Binary WebSocket，确保 Web 浏览器调试与移动端远程操控天然可用。

---

## 2. 核心领域模型与无缝多机拓扑

从 `v0.1.0` 演进并最终收敛为极简的 **`Project → Session` 两层对象 + `Hub / Node` 联邦模型**（彻底去除冗余的 `Workspace` 与多余的 `Host` 实体）：

```text
Harbor Daemon（单二进制按职责拆分为 Hub 与 Node）
 ├── Hub（控制面 · 唯一 SQLite `state.db`）
 │    ├── Projects（纯逻辑分组：只管名称、置顶与常用位置记录 `locations`，不绑死物理路径）
 │    │    └── Sessions（0..N，全局 UUID；直接绑定 <node_ref, root_path>；SQLite 持久化）
 │    │         ├── Live：活 PTY 留存在各自 Node 内存；承载 File Explorer / Git / Preview / Run / Forwards
 │    │         └── Stopped：停止进程后仍保留持久化 Session，可浏览文件与 Git Diff，一键 Restart / Resume
 │    └── Channels（统一协作群，不硬分 chat/swarm；scope 支持 Global / Project；成员仅存 session_id[]）
 └── Nodes（数据面 · 统一 NodeCore 执行器，后端按 node_ref 内存去重复用连接）
      ├── local                      内置本机 Node（PTY / SafePath FS / Git）
      ├── ssh:<ssh_host>             自动引导的远程 harbor-daemon --mode node（OpenSSH 控制隧道 + Bearer Token + 独立 forward_ssh_host）
      └── remote_daemon:<endpoint>   直连远端常驻 harbor-daemon Node（可按需绑定独立 forward_ssh_host）
```

### 2.1 Hub-and-Spoke 多机联邦设计（不做多端数据库同步）

- **单点控制中枢（唯一真相）**：全部组织结构与历史记录（`Projects` / `Sessions` / `Channels` / `Tasks`）只存放在主控 Hub 的一份 SQLite 中，**不做多 Daemon 双向同步**；前端默认连 1 个 Hub（也可切换目标 Hub）。
- **按 `node_ref` 内存连接去重**：用户只在“新建 Session”或“新建 Project 时可选初始位置”接触远端地址，UI 无独立 Host/Workspace 菜单；后端内存按 `node_ref` 对 SSH ControlMaster、SSH Port Forward 与 Node 控制面长连接自动去重复用，避免重复认证握手、事件重复接收与 `sshd` 限流。
- **统一 Session 控制面与持久化生命周期**：
  - 每个 Session 分配全局唯一 UUIDv4 并持久化进 Hub SQLite，直接记录 `<node_ref, root_path>`、启动预设/命令以及 `.harbor.toml` 命令与端口转发规则。
  - **Stop vs Delete**：`Stop` 仅停掉底层进程并使状态变为 `stopped`（Session 继续保留在侧边栏，可浏览文件与 Git Diff，可一键 `Restart` / `Resume` 以原 `session_id` 复活）；只有 `Delete` 才彻底删除。
  - Hub 重启或重连远端 `Node` 时直接同步远端活会话并接管 2 MiB 回放，保留原全局 `session_id`；本地离线会话自动保持为 `stopped` 供恢复。

### 2.2 目录、多仓、Git Worktree 与兼容策略

- **零额外心智负担**：添加单个目录时自动生成 `1 Project + 1 记忆位置`，侧边栏永远只有 `Project → Session` 两层，消除单目录套娃。
- **Explorer 与 Preview 100% 跟随焦点 Session**：右侧 `Files / Git / Run` 与中间 `Preview` 始终绑定当前焦点 Session 的 `<node_ref, root_path>`，Split View 切焦点时即时跟随，`Preview → To TUI` 绝不会贴错目标。
- **同目录多 Session 共享**：同一 `<node_ref, root_path>` 可并存多个 Session；Port Forward 按 `<ssh_host:root_path>` 去重，多个同目录 Session 共用同一条活跃隧道。
- **100% 向后兼容 `v0.1.0 / v0.2`**：启动时自动幂等迁移旧 `state.db` 中的 `projects` 与 `workspaces` 到抽象 `projects` + `project_locations`。

---

## 3. 分阶段需求清单

### Phase 1 & Phase 1.5（`v0.2.0` 收官）：高集成度单人 ADE、统一可拖拽工作台与无缝多机

目标：打磨每天高强度使用的交互细节，使 Harbor 在“抽象 Project + 绑目录 Session + 本地/远端同步开发 + TUI 深度联动”上真正顺手高效。

#### 1.1 领域模型收敛与 Project / Session 管理
- [x] **两层模型彻底收敛（`Project → Session` + `Hub / Node`）**：去除冗余的 `Workspace` 层，落地 `protocol_version: 3`、Session SQLite 持久化与 `Stop / Restart / Delete` 生命周期、`/api/sessions/{id}/{fs,git,forwards}` 统一路由、旧 `state.db` 幂等迁移、`--mode node` 无状态节点与 Docker E2E 验证。
- [x] **项目与目录日常管理**：接入 Electron 原生系统目录选择弹窗（`dialog.showOpenDialog`）、外部文件管理器打开（`shell.openPath`）、项目置顶（Pin）/ 重命名（`PATCH /api/projects/{id}`）与拖拽排序（`POST /api/projects/reorder`）。
- [x] **侧边栏交互与按状态整理**：点击有活跃会话的 Project 仅展开/折叠、点击 Session 才切换工作区焦点；支持 `Projects | States | Archived` 按状态分类查看（`Needs Input`、`Working`、`Done`、`Idle / Stopped`）与一键归档（`Archive` / `Unarchive`）。
- [x] **多仓 Git 管理可用化**：两行式仓库头彻底解决长分支名对仓库名的挤压截断，补全 Stage / Unstage / Discard / Commit、分支列表切换与新建、Commit 记录查看 Diff 及 Fetch / Pull / Push 同步能力。
- [ ] **全局快搜已落地，`.harbor.toml` 界面内编辑待后续按需补齐**：
  - [x] 支持跨仓 Quick Open（`Cmd+P` / `Ctrl+Shift+O`）与跨仓正文全文搜索（`Cmd/Ctrl+Shift+P`，`rg` 优先 + 纯 Rust 回退）。
  - [ ] 在界面内直接增删改记忆位置及 `.harbor.toml` `Commands` / `Port Forwards` 并一键重载（Run Tab 已支持自定义命令与 `tail -f`）。

#### 1.2 Local + Remote 多 Session 终端掌控
- [x] **会话日常操作增强**：会话 Tab 与侧边栏行内重命名（`PATCH /api/sessions/{id}`）、**水平/垂直自由分屏**与单面板临时最大化切换（`Ctrl+Shift+M`）、终端内容搜索（`Cmd+F` / `Ctrl+Shift+F`，`@xterm/addon-search`）、10 套终端配色预设 + 自定义背景/光标颜色、只写 OSC 52 与基础超链接跳转。
- [x] **终端美观度与实用高级特性**：提供连字（Ligatures，自动 DOM 渲染）开关、光标样式与闪烁/字距/内边距设置；补全右键菜单（复制/粘贴/清屏/搜索/分屏/导出 `.log`）、选中自动复制（Copy on Select）、剪贴板截图落盘注入、文件拖拽路径注入与 Tab 拖拽排序。
- [x] **基础重启闭环**：接入 `POST /api/sessions/{id}/stop` 与 `POST /api/sessions/{id}/restart`（带 ID 的精确 Agent 会话跟踪与轻量 Hook 自动 Resume 已整体调整至 Phase 2）。
- [x] **Remote 体验与常驻测试环境**：在新建入口提供类似 VS Code Remote-SSH 的「已保存 `~/.ssh/config` Host **或** 直接输入/粘贴 `ssh` 命令」双模式并支持一键保存；提供 Docker Compose 常驻远程测试容器（`docker/dev-remote/`）；支持 Port Forward 快捷 `Open` 链接、SSH 断线/exit 255 提示与一键重连及 `tail -f` 日志跟踪。

#### 1.3 Agent 状态感知与 TUI ↔ Preview 联动
- [x] **审批直达跳转与桌面注册**：底部状态栏与 `Cmd+K` / `Ctrl+Shift+K` 命令面板支持 `Alt+A` 一键跳转到等待人工审批的 Session；完成 Linux `.desktop` 桌面应用注册与生产包稳定性修复（外部 Agent CLI 侵入式 Hook / 会话 ID 追踪调整至 Phase 2）。
- [x] **TUI ↔ Preview 双向直通（Bug 修复与增强）**：
  - Preview → TUI：文件引用、行区间引用、Review 行级批注打包（`Send Review (N) to TUI`）通过 Bracketed Paste 注入；
  - TUI → Preview：修复 `Ctrl/Cmd+Click` 超链接触发两次的重复激活问题（`claimLinkEvent` 去重），完善路径/行号识别并滚到对应行。

#### 1.4 高质量文件与 Diff 预览（PreviewStage）
- [x] **状态记忆与 Markdown 初步渲染**：完成按 Session 记忆预览文件/Diff、行选区、`Preview | Source` 模式与滚动高度并跨刷新持久化，以及基于 `marked` + `dompurify` 的 GFM Markdown 排版预览。
- [x] **Markdown 图片体验修复与富媒体扩展**：限制 Markdown 内嵌图片最大尺寸（支持灯箱缩放预览）并支持工作区/本地路径图片安全加载（`/fs/raw`）；扩展 SVG `Preview | Source` 与 JSON `Tree | Source` 专有视图。
- [x] **多 Tab 预览与 CodeMirror 6 / 审阅闭环**：支持多预览 Tab 栏与独立视角持久化、CodeMirror 6 轻量编辑保存（`/fs/write`）、Diff `Unified | Split` 并排切换，以及行级/Diff Review 批注回传 TUI。

#### 1.5 前端视觉重塑与兼容性收口
- [x] **C3 暖炭浮岛视觉体系与桌面兼容性基线**（见 [DESIGN.md](DESIGN.md) 与 [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)）：完成无边框一体化顶栏（去除 GNOME 原生标题栏）、`40px` Activity Rail、`24px` 底部状态栏、Linux 1x 次像素渲染修复、UI 缩放（`Cmd/Ctrl + = / - / 0`）、自定义 Nerd Font（自动优先 `Maple Mono NF CN`）以及全屏 TUI（Codex/Claude）Alt-Screen 还原与 WebGL 安全降级。
- [x] **全局命令面板与快捷键**：`Cmd+K` / `Ctrl+Shift+K` 命令面板与 `Cmd+P` / `Ctrl+Shift+O` / `Cmd/Ctrl+Shift+P` 快搜支持跨 Project/Session 跳转、设置弹窗（`Cmd/Ctrl+,`）、分屏、预览与缩放调节。
- [x] **前端拆包优化与持续目视验收**：
  - [x] 每次前端改动以 `pnpm capture:ui` 导出 8 态画廊目视校验后再交付；
  - [x] 通过 `apps/web/vite.config.ts` `manualChunks` 拆分 `xterm`、`codemirror` 与 `markdown` 独立 chunk，优化前端打包结构。

---

### Gate 4 收口（Waves 0–5 与 Stage 1–4；待真机/CI 最终签收后进入 Phase 2）

已按[实施清单](../TODO.md)与 [ADR 0005](adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md) 完成 Waves 0–5 及 Stage 1–4 架构治理：`PROTOCOL_VERSION = 4`、统一 `NodeCore` 与 `SafePath`、`WsRuntime` 传输层隔离与 Origin/CORS 守卫、SSH 自动引导 `harbor-node` 与控制隧道恢复、SQLite 独立 worker、前端 6 个 Zustand Store 与按需加载（首屏 JS `< 1.1 MB` + `ChunkErrorBoundary`）、组件与 CSS `@layer` 分层、隔离的 `*-workbench.spec.ts` 基线、完整 5 套 CI 基线与静态 Linux `musl` Node 打包脚本。完成 Linux 物理桌面真机 IME 复核及 GitHub Actions `ubuntu-latest` `musl` 冒烟签收后，即可正式进入 Phase 2（`v0.3`）。

### Phase 2（v0.3）：零侵入 Daemon 调度中枢 · Agent Hook / 精确 Resume 与编排

目标：在保持克制、不破坏外部终端体验的前提下，引入轻量 Hook 与 `agent_session_id` 追踪，同时让 `harbor-daemon` 成为跨本地/远端 Agent 的控制总线，支持互发消息、派生子任务与隔离工作区。

- [ ] **注意力分配是工作台重点**：以 Session 为 IM 联系人，跨项目看谁在等我、为什么，以及哪些结果还没读。支持不切换焦点的只读快速预览；需要回应时再进入原 TUI。
- [ ] **易读的 Git Diff 与可持续阅读的文件预览**：改善查找、修改块导航和空白过滤，不做逐文件已阅、审阅基线或逐轮精细比对，不针对 PR 做优化。文件变化时自动刷新预览，保留阅读位置和批注，不覆盖未保存编辑；多方案、多图片比较复用现有 Tab 分屏。
- [ ] **文件批注与跨 Agent 交接（Handoff）**：逐处标注怎么改，支持整份文件评论及一条可选的批次总评，汇总后一次发给选定的 Agent。复用可持久化的任务草稿收集源码、Diff、终端摘录；需交接时补充目标、进展和待办，不迁移 Agent 私有运行状态。验收细节见 [TODO](../TODO.md)。
- [ ] **轻量 Agent CLI Hook 集成与 `agent_session_id` 动态追踪 / 精确 Resume**
  - 基于 Gate 4 已落地的 `workload`（`shell` / `agent_cli`）与 `agent_session_id` 字段，持久化外部 Agent CLI 自身的 `agent_session_id`。
  - 提供一键 Hook 探测/模板向导与统一入口 `harbor hook --ingest`（优先会话级注入，结合 `/proc/<pid>/fd` 与 `OSC 7501` 感知 `/clear`、`/resume` 导致的会话切换），实现带 ID 的精确自动 Resume。
- [ ] **零侵入 Agent 互联总线（CLI + MCP）**
  - 为 `harbor` CLI 新增通信与发现命令：`harbor sessions ls`、`harbor sessions tail <id>`、`harbor msg send <target_session_id> "..."`、`harbor task create/update`。
  - 新增 `harbor mcp` 本地 MCP Server 模式，供 `claude` / `codex` / `agy` 作为标准 MCP 工具调用。
  - 守护进程持久化消息信箱：支持消息入队，并在目标 Agent 进入 `idle` 或显式轮询时通过 Bracketed Paste 安全唤醒（避免打断正在打印的工具输出）。
- [ ] **任务派发与父子会话监控**
  - 主 Agent 可通过 `harbor spawn --role <reviewer|implementer|...> --path <dir> --task "..."` 拉起协作子会话，支持设置完成回调。
  - 前端左侧/总览呈现父子会话层级树、任务卡片与全局调度状态面板（谁在运行、谁派给谁、阻塞在何处审批）。
- [ ] **远端常驻 `harbor-node` 管理体验深化**
  - 在 Gate 4 已落地的 SSH 自动探测/上传引导与控制隧道基础上，补充前端引导分阶段进度展示及已有常驻节点的一键版本检查/升级体验。
- [ ] **隔离目录小工具（Git Worktree）**
  - 新建 Session 时按需快捷 `git worktree add` 派生隔离目录供并行 Agent 使用，审阅合并后安全清理。

---

### Phase 3（v0.4+）：协同体验跃迁（群聊协同、远程操控与内置浏览器）

目标：解锁团队化 Agent 协同画布、随时随地的跨端远程掌控，以及 Web 开发调试闭环。

- [ ] **统一协作群（Channel）**
  - 统一 `Channel` 模型（不硬分 `chat` 与 `swarm` 两种 mode）；`scope` 支持灵活挂靠 `Global | Project`（UI 仅在有群或当前新建上下文展示，不渲染空占位）。
  - 成员表只存全局 `session_id[]`，天然跨目录、跨机器乃至跨 Project 拉齐 `@claude` / `@codex` / `@agy` 讨论协作，并支持按需附加任务清单与 Role 团队模板。
- **移动端暂缓**：保留 Web 客户端与 Hub 的协议边界，不排移动端开发。等 Agent Hook 完成后，再评估是否需要手机端查看输出、接收提醒和回复。
- **Phase 3 体验候选（非交付承诺）**：
  - 终端与导航：输出书签、跨 Session 历史搜索、临时终端、布局预设、命令面板最近使用项。
  - 会话上下文：发现已有 Agent 会话、只读额度与重置时间、开发服务端口发现、侧栏上下文摘要、离席后的进展摘要。
  - 项目与预览：项目操作手册、自定义面板；图片区域批注是文件批注的可选增强，不单设图片审阅流程。
- [ ] **内置浏览器（Electron `WebContentsView`）**
  - 将内置 Chromium 页面作为 PreviewStage 原生 Tab，直接访问本地 Dev Server 或 SSH Port Forward 映射出的 Web 服务（无 iframe 同源/CSP 限制）。
  - 打通浏览器 **Console 报错 / 网络错误 / 选中 DOM 元素 / 区域截图 → 一键作为上下文注入当前 TUI Agent**。
