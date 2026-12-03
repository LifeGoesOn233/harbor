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
 └── Nodes（数据面 · 无状态执行器，后端按 node_ref 内存去重复用连接）
      ├── local                      内置本机 Node（PTY / FS / Git）
      ├── ssh:<ssh_host>             L1 零侵入 SSH Driver（ssh/sftp/按 <ssh_host:root_path> 去重的端口转发）
      └── remote_daemon:<endpoint>   L2 远端常驻 harbor-daemon Node（经隧道或直连接入，Hub 重启保活）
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

### Phase 1（当前主攻 — v0.2）：高集成度单人 ADE 与无缝多机工作台

目标：打磨每天高强度使用的交互细节，使 Harbor 在“抽象 Project + 绑目录 Session + 本地/远端同步开发 + TUI 深度联动”上真正顺手高效。

#### 1.1 领域模型收敛与 Project / Session 管理
- [x] **两层模型彻底收敛（`Project → Session` + `Hub / Node`）**：去除冗余的 `Workspace` 层，落地 `protocol_version: 3`、Session SQLite 持久化与 `Stop / Restart / Delete` 生命周期、`/api/sessions/{id}/{fs,git,forwards}` 统一路由、旧 `state.db` 幂等迁移、`--mode node` 无状态节点与 Docker E2E 验证。
- [ ] **项目与目录全生命周期**：接入 Electron 原生系统目录选择弹窗（`dialog.showOpenDialog`）、项目置顶（Pin，复用 SQLite `pinned` 字段）、重命名、一键刷新/重载 `.harbor.toml`、外部编辑器/文件管理器打开逃生舱。
- [ ] **可视化 Location 与 Remote 配置完善**：支持在界面内完整增删改记忆位置及 `Commands` / `Port Forwards`，无需手写 `.harbor.toml`；在“新建 Session”内提供轻量 Git Worktree 派生选项。
- [ ] **全局快速定位**：支持跨仓文件名快搜 Quick Open（`Cmd/Ctrl+P`）与基于 `grep-searcher`（ripgrep 内核）的跨仓正文全文搜索。

#### 1.2 Local + Remote 多 Session 终端掌控
- [ ] **会话操作增强**：会话 Tab 重命名、拖拽排序、**水平/垂直自由分屏**与单面板临时最大化切换、终端内容搜索（`Cmd/Ctrl+F`，`@xterm/addon-search`）、清屏与导出会话日志。
- [x] **无痛恢复与续接（Restart / Resume）基础闭环**：接入 `POST /api/sessions/{id}/stop` 与 `POST /api/sessions/{id}/restart`（支持传递 `resume: true` 追加 `preset.resume_args`，完整保留原 `<node, root_path>` 与全局 `session_id`）。
- [ ] **Remote 体验拉齐**：支持一键在远端节点直接拉起远端 TUI Agent；Port Forward 启动后显示可点击快捷 URL 按钮；SFTP 断线显示清晰错误与一键重连；支持远端日志 `tail -f` 实时流预览。

#### 1.3 深度 Agent TUI 集成
- [ ] **Hook 一键向导**：自动探测本机 `claude` / `codex` / `agy` 安装状态，在设置/侧边栏提供一键生成与校验 Hook 模板，确保 L1 精准状态灯开箱可用。
- [ ] **驾驶舱信息密度**：左侧与 Tab 展示最近一条状态摘要（如 `Waiting approval: cargo test`）、运行时长与未读完成徽章；提供快捷键直接跳转到**下一个等待人工审批的 Agent**。
- [ ] **TUI ↔ Preview 双向直通**：
  - Preview → TUI：文件引用、行区间引用、Diff 批注通过 Bracketed Paste 注入；
  - TUI → Preview：识别终端输出里的路径与行号（如 `src/ssh.rs:142`），点击直开 Preview 并滚到对应行；
  - **富媒体/文件拖入**：支持剪贴板截图粘贴（自动存临时图片并把路径送入 TUI）与系统文件拖拽路径注入。

#### 1.4 高质量文件与 Diff 预览（PreviewStage）
- [ ] **多 Tab 预览与 CodeMirror 6 升级**：支持打开多个预览 Tab，使用 CodeMirror 6 替代全量 `highlight.js` DOM 渲染以彻底解决大文件卡顿，支持预览内查找与按需轻量编辑保存。
- [ ] **富媒体渲染**：支持 Markdown 排版渲染（含表格 / 代码块 / Mermaid 图表）、图片 / SVG / JSON 树预览。
- [ ] **代码审阅闭环**：Diff 支持 Unified / Side-by-Side 切换、对选中改动行/Hunk 添加文字批注并一键打包发送回活跃 TUI；支持基础 `git add`（Stage / Unstage）操作。

#### 1.5 前端视觉重塑与兼容性收口
- [x] **C3 暖炭浮岛视觉体系与桌面兼容性基线**（见 [DESIGN.md](DESIGN.md) 与 [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)）：完成无边框一体化顶栏（去除 GNOME 原生标题栏）、`40px` Activity Rail、`24px` 底部状态栏、Linux 1x 次像素渲染修复、UI 缩放（`Cmd/Ctrl + = / - / 0`）、自定义 Nerd Font（自动优先 `Maple Mono NF CN`）以及全屏 TUI（Codex/Claude）Alt-Screen 还原与 WebGL 安全降级。
- [x] **全局命令面板与快捷键**：`Cmd/Ctrl+K` 命令面板支持跨 Project/Session 跳转、设置弹窗（`Cmd/Ctrl+,`）、分屏、预览与缩放调节。
- [ ] **构建体积与持续目视验收**：按需拆包控制首屏 JS 体积；每次前端改动以 `pnpm capture:ui` 导出 8 态画廊目视校验后再交付。

---

### Phase 2（v0.3）：零侵入 Daemon 调度中枢 & 工作区编排

目标：让 `harbor-daemon` 成为跨本地/远端 Agent 的零侵入控制总线，使 Agent 之间无需改造源码即可互发消息、派生子任务与隔离工作区。

- [ ] **零侵入 Agent 互联总线（CLI + MCP）**
  - 为 `harbor` CLI 新增通信与发现命令：`harbor sessions ls`、`harbor sessions tail <id>`、`harbor msg send <target_session_id> "..."`、`harbor task create/update`。
  - 新增 `harbor mcp` 本地 MCP Server 模式，供 `claude` / `codex` / `agy` 作为标准 MCP 工具调用。
  - 守护进程持久化消息信箱：支持消息入队，并在目标 Agent 进入 `idle` 或显式轮询时通过 Bracketed Paste 安全唤醒（避免打断正在打印的工具输出）。
- [ ] **任务派发与父子会话监控**
  - 主 Agent 可通过 `harbor spawn --role <reviewer|implementer|...> --path <dir> --task "..."` 拉起协作子会话，支持设置完成回调。
  - 前端左侧/总览呈现父子会话层级树、任务卡片与全局调度状态面板（谁在运行、谁派给谁、阻塞在何处审批）。
- [ ] **远端常驻 `harbor-node` 管理体验深化**
  - 支持在远端机器自动探测/一键部署同版本 `harbor-daemon --mode node` 经 SSH 隧道接入 Hub，形成完整的零安装升级路径。
- [ ] **隔离目录小工具（Git Worktree）**
  - 新建 Session 时按需快捷 `git worktree add` 派生隔离目录供并行 Agent 使用，审阅合并后安全清理。

---

### Phase 3（v0.4+）：协同体验跃迁（群聊协同、远程操控与内置浏览器）

目标：解锁团队化 Agent 协同画布、随时随地的跨端远程掌控，以及 Web 开发调试闭环。

- [ ] **统一协作群（Channel）**
  - 统一 `Channel` 模型（不硬分 `chat` 与 `swarm` 两种 mode）；`scope` 支持灵活挂靠 `Global | Project`（UI 仅在有群或当前新建上下文展示，不渲染空占位）。
  - 成员表只存全局 `session_id[]`，天然跨目录、跨机器乃至跨 Project 拉齐 `@claude` / `@codex` / `@agy` 讨论协作，并支持按需附加任务清单与 Role 团队模板。
- [ ] **跨端远程操控（Web / Mobile）**
  - 为 Hub 提供安全外联模式（Tailscale / SSH Tunnel + Bearer Token / Passkey 鉴权）与移动端自适应轻量界面，支持在手机端实时查看终端输出、接收 `waiting_approval` 提醒、一键确认放行或发送指令。
- [ ] **内置浏览器（Electron `WebContentsView`）**
  - 将内置 Chromium 页面作为 PreviewStage 原生 Tab，直接访问本地 Dev Server 或 SSH Port Forward 映射出的 Web 服务（无 iframe 同源/CSP 限制）。
  - 打通浏览器 **Console 报错 / 网络错误 / 选中 DOM 元素 / 区域截图 → 一键作为上下文注入当前 TUI Agent**。
