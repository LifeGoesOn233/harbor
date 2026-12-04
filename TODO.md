# Harbor 待办与优化清单（TODO）

> 说明：所有涉及接入/修改外部 Agent CLI Hook、追踪内部会话 ID 与自动 Resume 的能力均已统一收归 **Phase 2**；Phase 1 聚焦每天高强度使用的 **日常终端体验、多仓 Git 管理、文件/Markdown 预览、SSH 远程接入与侧边栏状态整理**。

---

## 已完成（`v0.2.0` Release 基线）

- [x] **Linux 字体渲染与终端核心能力**：修复 96 DPI 字体清晰度（14px 整数默认 + Unicode 11 宽字符）、`Ctrl+Shift+F` / `Cmd+F` 终端内搜索、`Shift+Enter` 换行、`Ctrl+Shift+C/V` 复制与 Bracketed Paste、只写 OSC 52、OSC 8 链接。
- [x] **左侧列表与工作台交互（Phase 1A+）**：Project 置顶（Pin）/ 行内重命名 / 拖拽排序、Tab 行内重命名、水平/垂直分屏、单 Stage 最大化（`Ctrl+Shift+M`）、底部审批计数与 `Alt+A` 跳转、Electron 原生目录选择弹窗。
- [x] **文件预览状态按 Session 持久化**：切换 Session/Project 或刷新页面后保留已打开的文件/Diff、行选区、`Preview | Source` 模式与滚动条位置。
- [x] **Linux 桌面应用注册**：编译 Release `harbor-daemon` / `harbor-cli` 并安装 `~/.local/share/applications/harbor.desktop`、`harbor-desktop` 包装器与系统图标（匹配 `StartupWMClass=harbor`）。
- [x] **Agy CLI 生产包黑屏修复**：修复 `vite build` 压缩 `@xterm/xterm@6.0.0` `requestMode()` 引起的 `ReferenceError: n is not defined`。
- [x] **Batch 1 体验增强**：5 套终端配色主题预设（默认 Ghostty Carbon）、`Ctrl/Cmd+Click` OSC 8 `file://` 与纯文本路径跳转 Preview、Markdown 渲染预览（含 GFM 表格与代码高亮）。
- [x] **`Ctrl/Cmd+Click` 终端超链接触发两次修复**：按事件对象与时间窗口共享去重 `claimLinkEvent`，确保 overlapping OSC 8 / `WebLinksAddon` / 纯文本路径仅触发一次打开与 Preview 读取。
- [x] **Markdown 预览图片约束、灯箱放大与本地图片安全加载**：新增 `GET /api/sessions/{id}/fs/raw` 安全静态资源读取，支持工作区相对路径、`file://` 与独立图片预览（限制宽高自适应 + 点击灯箱放大 + 加载失败清晰占位）。
- [x] **Git 多 Repo 面板排版挤压修复与完整交互能力**：两行式仓库头彻底解决长分支名挤压仓库名问题；支持多仓/Worktree 状态刷新、点击展开/折叠、行内 `Stage / Unstage / Discard / Commit`、分支列表切换与新建、`Fetch / Pull / Push` 及 `Recent Commits` 点击查看 Commit Diff。

---

## Phase 1 · P0 急修 Bug（已完成）

> 本轮 3 项 P0 已全部完成并通过 Rust 单测、Clippy 与 Playwright Web/Electron E2E 验收；后续按计划从 **Phase 1 · P1** 继续推进。

---

## Phase 1 · P1 左侧边栏交互与按状态视图（已完成）

- [x] **点击 Project 仅展开 / 折叠，点击 Session 才切换焦点**
  - 将有活跃会话的 Project 行单击交互收敛为纯展开/折叠切换（空 Project 保留切换激活以进入快速启动页）；只有点击具体的 Session 行或 Tab 时，才切换当前活跃终端焦点以及右侧 Explorer / Git / Preview 上下文。
- [x] **侧边栏按 Session 状态分类与归档（State Views & Archive）**
  - 在左侧边栏新增 `Projects | States | Archived` 视图，按 `Needs Input`、`Working`、`Done`、`Idle / Stopped` 实时分组展示，并支持 `PATCH /api/sessions/{id}` 持久化 `archived`（一键归档停用 PTY / 一键恢复，保留文件浏览）。

---

## Phase 1 · P1 终端高级功能与视觉打磨（已完成）

- [x] **字体连字（Ligatures）开关与排版微调**
  - Settings 新增 `Ligatures (DOM)` 开关（开启 `liga`/`calt` 自动使用 DOM 渲染器）、`Cursor Style (Bar / Block / Line)` 与闪烁开关、`Letter Spacing` 与 `Terminal Padding` 滑动微调。
- [x] **更多精选终端配色与终端增强交互**
  - 终端主题扩展至 10 套预设（新增 `Gruvbox Dark`、`Nord`、`Dracula`、`Rosé Pine`、`One Dark Pro`）并支持自定义背景/光标取色微调。
  - 补全终端右键菜单（Copy / Paste / Clear Buffer / Find / Split Right / Split Down / Export Session `.log`）、Copy on Select 开关、剪贴板截图粘贴落盘（`POST /api/sessions/{id}/fs/paste-image`）、文件拖拽路径注入与 Tab 拖拽排序（按项目持久化顺序）。

---

## Phase 1 · P1 SSH / 远程体验与常驻测试容器（已完成）

- [x] **SSH 连接入口升级（类 VS Code Remote-SSH）**
  - 新建 Project / Session 弹窗集成 `<SshTargetPicker />`：同时支持选择/过滤 `~/.ssh/config` 已保存 Host，以及直接粘贴完整 `ssh` 命令（如 `ssh -p 2222 user@host -i ~/.ssh/id_ed25519` 或 `user@host:2222`），自动解析参数并支持 `POST /api/ssh/hosts` 一键保存至 `~/.ssh/config`。
  - 补充活跃 Port Forward 快捷 `Open` 按钮、Run Tab 自定义命令 / `tail -f` 日志跟踪、以及 SSH 断线/exit 255 提示与一键 `Reconnect SSH`。
- [x] **Docker Compose 常驻远程测试容器**
  - 新增 `docker/dev-remote/{Dockerfile,entrypoint.sh,compose.yml,README.md}` 及 `justfile` 快捷命令（`dev-remote-up` / `dev-remote-down`），内置 `sshd` + `harbor-daemon --mode node` + 多仓 Git 样板目录。

---

## Phase 1 · P2 效率增强（预览与全局检索）（已完成）

- [x] **全局快搜**
  - 后端新增 `GET /api/sessions/{id}/fs/files` 与 `GET /api/sessions/{id}/fs/search`（`rg` 优先 + 纯 Rust 跨平台回退，同步覆盖 `/node/fs/*`）；前端支持 `Ctrl/Cmd+P` 跨仓文件快搜（Quick Open）与 `Ctrl/Cmd+Shift+P` 全文搜索，点击结果直达 Preview 目标行。
- [x] **PreviewStage 深度升级**
  - 支持按 Session 记忆的多 Tab 预览栏（`.preview-tab-bar`，支持切换/中键/按钮关闭并持久化）、Diff `Unified | Split` 并排视图、JSON `Tree | Source` 树形视图、SVG `Preview | Source` 切换、CodeMirror 6 轻量编辑保存（`POST /api/sessions/{id}/fs/write`）以及对选中行/Diff 添加 Review 批注并一键 `Send Review (N) to TUI`。

---

## Phase 1.5 · 实测反馈与工作台精简重构（已随 `v0.2.0` 收官完成）

> 基于实测体验反馈，已按三批（Batch A / B / C）完成全部问题修复与工作台架构升级。

### Bug 修复
- [x] **远程 Session 无法自动 Rename**
  - 修复 `crates/harbor-daemon/src/pty.rs` 中 `osc_title_allowed`（允许 `RemoteNodePty` / `RemoteSshShell` 非纯 Shell 预设响应 `OSC 0/2` 动态标题），并修复 `crates/harbor-daemon/src/routes.rs` 中 `list_sessions` 对未手工锁定标题（`title_locked == false`）的远端实时标题回写与持久化逻辑。
- [x] **`Find in Terminal` 状态按 Session 隔离**
  - 将 `App.tsx`、`WorkbenchStage.tsx` 与 `TerminalPane.tsx` 的搜索触发器改为 `{ sessionId, seq } | null`，确保仅当前匹配且激活的 Terminal 会话响应打开/关闭搜索栏，切换 Tab 或项目互不干扰。
- [x] **补齐可见且易用的归档（Archive）入口并扩展归档粒度**
  - 修复 `.row-action-tray` 悬浮层叠与鼠标命中问题，并在左侧列表（`LeftSidebar.tsx`）与工作区 Tab（`WorkbenchStage.tsx`）加入项目与会话右键菜单（`Rename` / `Archive` / `Delete`）。
  - 扩展 `Project.archived` 协议（SQLite 自动迁移 + `PATCH /api/projects/{id}`，`harbor-daemon` 归档项目时自动停止对应会话并清理转发），在 `Archived` 视图同时展示 **Archived Projects** 与 **Archived Sessions** 并支持一键恢复。

### 界面精简与右侧板块调整
- [x] **移除右侧面板顶部冗余二级信息**
  - 去掉右侧面板顶部 `Explorer` 标题行与重复展示 Session 名称和目录路径的上下文块。
- [x] **移除 Git 面板顶部冗余汇总过滤条**
  - 去掉 `2 repos · 1 dirty` 及 `All | Dirty` 一行二级信息条，自动将有变更的仓库排在前面并保持紧凑布局。
- [x] **移除终端顶栏多余的 `cwd: ...` 下拉框**
  - 移除终端顶栏冗余的 `cwd:` 子目录选择下拉框，精简操作栏。
- [x] **将右侧 `Run` 板块替换为 `TODO` 板块**
  - 新增 `TodoPanel.tsx` 作为右侧栏第三个 Tab，自动发现并解析工作区 `TODO.md`，支持直接在文件内切换 `[ ]` / `[x]` 勾选状态、跳转文件对应行号以及一键 `To TUI` 发送任务引用。
  - 原 `.harbor.toml` 目录快捷命令、SSH 端口转发开关与 `tail -f` 收纳至底部状态栏弹出面板 `StatusRunPopover.tsx`。

### 统一中间工作区多 Tab / 自由分屏布局
- [x] **统一终端 Session 与文件/Diff 预览为同级多 Tab / 自由多 Pane 编排（按项目隔离 + VS Code 预览/常驻机制）**
  - 按项目隔离树形布局 `workbenchLayout.ts`（`harbor.workbenchLayouts.v3`）与 `WorkbenchStage.tsx`，跨项目不混排；关闭工作区终端 Tab（`×` / 中键 / `Close Tab`）仅关闭视图 Tab，不会销毁或停止左侧后台 Session，重新点击侧边栏行即可零丢失恢复。
  - 引入类 VS Code 单击预览 / 双击常驻机制（斜体 `isPreview` Tab 会在同类型再次单击时原地复用替换，双击 Tab、双击侧边栏条目、输入/编辑、拖拽或分屏即转为常驻 Tab），同时将预览文件/Diff 的操作栏（`To TUI`、`Edit`、`Annotate`、`Preview|Source`、`Split|Unified` 等）合并至顶栏 `.wb-pane-header`，消除多余二级工具条。
  - 通过 Portal 保活与 `.wb-drop-catch-layer` 确保同项目内任意终端/预览区域均支持拖拽混排、四向分屏与零闪烁切换；默认打开文件/Diff 采用 Option A（复用预览 Pane 或自动右侧拆出）。
- [x] **移除顶栏冗余的 `Toggle Preview` 按钮**
  - 移除顶栏独立 `Preview` 开关按钮（保留 `Ctrl/Cmd+E` 快速收起/恢复预览 Tab 快捷键）。
- [x] **增强分屏控制与类 VS Code 拖拽分屏 / 跨组拖拽 Tab**
  - 为每个 Pane 标题栏提供 `Split Right` 与 `Split Down` 分屏入口，并支持类 VS Code 拖拽 Tab 至目标 Pane 中央/上下左右边缘实现自由混排、二分/四分/多向分屏与拖拽调宽/调高。

### Diff 视图体验升级
- [x] **升级 Diff 视图至 Zed / VS Code 级阅读与变更标注体验**
  - 后端新增 `GET /api/sessions/{id}/git/structured-diff` 与 `GET /api/sessions/{id}/git/file-changes`（覆盖 Local 与 Remote Node），基于 `@codemirror/merge` 构建 `CodeMirrorDiffView.tsx`，支持按文件折叠、语法高亮、内联字词差异、`collapseUnchanged`、`Unified | Split` 切换，彻底去除原始 `diff --git` 头部噪声。
  - 文件 Source 预览与 `CodeMirrorEditor.tsx` 均接入 Git 行级变更 gutter 标注（绿色 Added / 琥珀色 Modified / 红色 Deleted），保存编辑后自动刷新。

---

## 待处理优化与架构整理（v0.2.x）

- [ ] **Git Diff 视图多余绿色下划线清理**
  - 排查并移除 `CodeMirrorDiffView`（`@codemirror/merge`）中新增行出现的绿色下划线/底边线（疑似 `<ins>` 默认样式或 `.cm-insertedLine` / 内联差异高亮边框残留），让 Diff 阅读更干净。
- [ ] **Session 状态图标与语义配色增强**
  - 重新打磨各会话状态（`working`、`waiting_approval`、`done`、`idle`、`stopped`、`exited`）的图标样式与色彩区分度，提升侧边栏与 Tab 的一眼辨识度。
- [ ] **系统性架构 Review 与临时 Patch / 短路修复整合**
  - 全面梳理前期快速迭代引入的临时修复、短路兼容与分散状态逻辑，合并整理为清晰、合理的长期架构，保持前后端代码整洁可维护。

---

## Phase 2（侵入式 Agent CLI 改造 · Hook · 精确 Resume · 多机与协同编排）

> 原规划或讨论中需要向外部 Agent CLI（`claude`、`codex`、`agy` 等）注入配置/Hook 或依赖其内部会话格式的改造，全部集中在此阶段推进：

- [ ] **轻量无感 Hook 与 `agent_session_id` 动态追踪 / 精确 Resume**
  - 区分 `shell` 与具体 `agent_cli` Session 类型，并增加可选的 `agent_session_id` 字段。
  - 通过轻量不污染全局的 Hook 入口（`harbor hook --ingest` / 会话级配置注入）+ `/proc/<pid>/fd` + `OSC 7501` 捕捉 `/clear`、`/resume` 带来的内部会话 ID 切换，实现带精确 ID 的一键 Resume（如 `agy --resume <id>`、`claude --resume <id>`、`codex resume <id>`）。
  - Settings 提供 Agent CLI 探测与一键模板安装/卸载向导。
- [ ] **内置 Editor 深化（语法高亮、文件内 Git 改动标注与编辑能力）**
  - 进一步完善内置编辑器对多语言语法高亮、基础代码编辑辅助以及在编辑器内实时标注 Git modified / added 变更行的支持。
- [ ] **零侵入 Daemon 调度总线与父子任务编排（CLI + MCP）**
  - 补全 `harbor msg send`、`harbor spawn`、`harbor mcp` 本地 MCP Server 与基于状态信箱的安全唤醒。
  - 前端呈现父子会话层级树、任务卡片与全局调度状态。
- [ ] **远端 Node 自动部署与轻量 Git Worktree 派生**
  - 支持远端自动探测/部署同版本 `harbor-daemon --mode node`；支持从“新建 Session”快速 `git worktree add` 派生隔离工作区并在审阅后安全清理。
