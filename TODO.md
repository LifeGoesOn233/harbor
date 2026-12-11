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

- [x] **Git Diff 视图多余绿色下划线清理**
  - 已在 [CodeMirrorDiffView.tsx](apps/web/src/components/CodeMirrorDiffView.tsx) 的 `SHARED_DIFF_THEME` 与 [preview.css](apps/web/src/styles/preview.css) 覆盖 `@codemirror/merge` 默认 `linear-gradient` 2px 底线，消除新增/删改行内多余绿红下划线。
- [x] **Session 状态图标与语义配色增强**
  - 在 [tokens.css](apps/web/src/styles/tokens.css)、[SessionStateBadge.tsx](apps/web/src/components/SessionStateBadge.tsx) 与 [layout.css](apps/web/src/styles/layout.css) 中引入清晰分离的 6 态定制 SVG 轮廓与语义色板：`working`（青蓝双弧旋转加载）、`waiting_approval`（明琥珀呼吸感叹徽标）、`done`（翠绿完成对勾）、`exited(0)`（冷灰方框退出）/ `exited(≠0)`（珊瑚红错误叉号）、`stopped`（暖灰停止方块）与 `idle`（空心待命环）。
- [x] **系统性架构 Review 与临时 Patch / 短路修复整合**
  - Wave A：完成分屏 DOM 直拖降频、`React.memo` 子树隔离、消除 `workbenchLayouts` 双写 `localStorage` 与 `CodeMirrorEditor` 击键重建 Gutter、`App.tsx` 模态框拆分、`index.css` 七模块拆包及遗留死代码清理。
  - Wave C：将 1959 行 `routes.rs` 按域拆分为 `routes/{mod,projects,sessions,fs,git,forwards,ws}.rs`，通过 `dispatch_git_action` 去除 6 组重复分支，并消除 `@codemirror/theme-one-dark` 的 `#282c34` 槽位色泄漏，彻底对齐 C3 Warm Obsidian。
- [x] **可选后端 Daemon 连接切换**
  - 前端 `api/client.ts` 将冻结的 `DAEMON_BASE` 改为动态 `getActiveDaemonBase()` 与 `harborWs.reconnect()`，并新增 [DaemonSwitcherPopover.tsx](apps/web/src/components/DaemonSwitcherPopover.tsx) 支持预设/自定义 Hub URL 连通性探测（`/api/health`）、持久化多配置档案与实时热切换。
- [x] **底部状态栏信息重构**
  - 新增 `GET /api/runtime/status`（`RuntimeStatusResponse`、`NodeRuntimeStatus`、`WsServerEvent::NodesChanged`）、[RemoteNodeClient](crates/harbor-daemon/src/node.rs) 运行态追踪及 [NodesStatusPopover.tsx](apps/web/src/components/NodesStatusPopover.tsx)；底部状态栏展示活跃/总 Session、节点在线状态与 SSH 转发数量，移除冗余字体名称，保留 UI Zoom（`100%`）与 Shortcuts 入口。
- [x] **轻量级 Editor 语法高亮（免 LSP）**
  - 引入 CodeMirror 6 只读与编辑统一渲染器（[CodeMirrorDocumentView.tsx](apps/web/src/components/preview/CodeMirrorDocumentView.tsx)），按需动态懒加载多语言（Rust/JS/TS/Python/C/C++/CUDA/Go/YAML/CSS/HTML/XML/URDF/SQL 及 `@codemirror/legacy-modes` Shell/TOML/CMake/Dockerfile/Protobuf/Lua/Properties/Diff/Ruby/Java），零 LSP 依赖与视口虚拟化。
- [x] **Editor / Previewer 选中行右键发送到指定 Session**
  - 新增 [SendToSessionMenu.tsx](apps/web/src/components/preview/SendToSessionMenu.tsx)，在代码视图、编辑器、Diff 与 Markdown 预览中选中行/片段后支持右键直发或从活跃 Session 列表中选择指定目标发送。
- [x] **终端字体与渲染方案深入优化**
  - 优化 Linux/Electron 下终端渲染：`webglPool` 在 Linux 1x（96 DPI）下 `auto` 模式自动优先清晰 RGB 次像素 DOM 渲染，2x HiDPI 自动走硬件 WebGL；修复粗体字重（`700`）、`rescaleOverlappingGlyphs`、`text-rendering: auto` 与 `document.fonts` / DPR 变化后的字符度量重载。
- [x] **更丰富的图标体系**
  - 新增统一 `16×16` 细线条矢量图标组件 [FileTypeIcon.tsx](apps/web/src/components/icons/FileTypeIcon.tsx)（覆盖 Rust/TS/JS/Python/C/C++/CUDA/Go/Markdown/JSON/YAML/TOML/Docker/Shell/SQL/CSV/Image/PDF/Media/Lock/Git 及语义化目录色调）与 [AgentPresetIcon.tsx](apps/web/src/components/icons/AgentPresetIcon.tsx)（Claude Code / Codex CLI / Agy CLI / Shell），全量接入 Explorer、Git Diff 面板、Workbench Tabs、Quick Open、New Session 与 LeftSidebar。
- [x] **高亮指示条与边框视觉融合打磨**
  - 打磨 [workbench.css](apps/web/src/styles/workbench.css)、[layout.css](apps/web/src/styles/layout.css) 与 [sidebar.css](apps/web/src/styles/sidebar.css)：移除 `.wb-pane` 外框 `border-top` 防圆角裁切，改为分屏标题栏顶部内嵌渐隐铜色光束（非焦点分屏轻微降对比度），统一极细分隔线、内侧高光与左侧栏/活动条圆角 pill 指示条融合。
- [x] **扩展多格式文件原生预览（PDF / 图片 / 视频等）**
  - 后端 `/fs/raw` 与 `/node/fs/raw` 升级为 HTTP `Range`（`206 Partial Content`）流式传输并扩展 MIME 识别；前端新增 [MediaPreview.tsx](apps/web/src/components/preview/MediaPreview.tsx) 与 [CsvTableView.tsx](apps/web/src/components/preview/CsvTableView.tsx)，原生支持 PDF 内嵌查看、图片缩放与透明棋盘格、Video/Audio 播放及 CSV/TSV 表格视图。
- [x] **全局与终端快捷键整体梳理**
  - 建立统一快捷键注册表 [shortcuts.ts](apps/web/src/utils/shortcuts.ts)：Linux/Windows 放行全部裸 `Ctrl+A..Z` 直通终端（兼容 `tmux`/readline/Vim/Agent TUI），全局绑定无冲突的 `Ctrl+Shift+K/O/P/F/M`、`Alt+A`、`Ctrl+,` 与 Zoom 键（macOS 保留 `Cmd+*`），并在 [SettingsModal.tsx](apps/web/src/components/SettingsModal.tsx) 新增 `Shortcuts` 标签页提供完整快捷键与放行策略总览。
- [x] **终端默认行高（`lineHeight`）调整为 `1.0`**
  - 已在 [appearance.ts](apps/web/src/utils/appearance.ts) 将默认 `terminalLineHeight` 调整为 `1.0`（含 schema v2 一次性迁移），并同步更新 [SettingsModal.tsx](apps/web/src/components/SettingsModal.tsx) 滑块范围为 `1.00 ~ 1.50`。
- [x] **终端渲染超出边界（底部裁切与右侧溢出）修复**
  - 分离外层 `.xterm-host` padding 与内层零 padding `.xterm-mount` 容器，并新增 `fitTerminalSafely` 精确扣减实测滚动条与像素边界，彻底解决底行裁半行与右侧列溢出问题。

### 进入 Phase 2 前的实施清单（按依赖顺序）

#### 1. 建立可复现、可诊断的行为基线
- [x] Linux Electron 冒烟和截图默认后台渲染，不抢桌面焦点；保留显式真机模式。现有画廊用于目视检查，不代表所有行为已验证。
- [x] **盘点并实跑现有基线**（首轮 11/11；[覆盖、缺口与重跑方法](docs/e2e-baseline.md)）：按「用户承诺 → 失败模式 → 观测证据 → 已有用例或缺口」列清单。记录同一工作区版本下 Web、Electron、SSH、Remote Node 各自结果和重跑命令；跳过、缺依赖和失败分开记录。
- [x] **建立 `ime-right-edge` 单场景**（修前连续两次复现横移；修后相同断言连续两次通过，原生候选窗仍待实测）：固定字体、窗口、DPR、光标列；保留组词前/中/后三帧、Pane/textarea/预编辑框几何、scrollLeft、PTY 行列与最终输入。页面内 composition 和系统候选窗分开验收，不用粘贴中文冒充输入法。
每次修复优先扩展现有用例，断言用户结果（PTY 实收、工作树、网络对端、实际解码），不按风险域凑数。保留独立重跑、trace 与关键帧；环境允许时直接跑完整四套，不将搭建 PR/夜间分层 CI 设为门槛。

#### 2. 用基线修复日常痛点
- [x] **选区 → 正确 TUI**：顶栏和右键都保留源码行区间；断言指定 PTY 收到正确引用且其他 Session 未收到。投递失败不显示成功、不清空 Review 批注。
- [x] **Tab 右键菜单定位**：在右侧分屏文件 Tab 上右键，菜单紧邻点击点，靠近窗口边缘向内展开，不被 Pane 裁切；用后台 E2E 验位置并留图。
- [x] **Ctrl+Click 终端链接后的残余拖选**：不再拦截 xterm 用于结束选区的 document mouseup；验证预览只打开一次、松手后移动不选中、普通拖选仍可用。
- [x] **TUI 内 Ctrl+左键重复打开链接**。已复现 Harbor 打开 URL 的同时，启用鼠标上报的前台 PTY 收到同一次按下与释放。现在链接点击仅由 Harbor 打开；回归检查一次打开、PTY 实收字节、链接上的普通点击、空白处的 Ctrl+点击及 Shell 拖选。
- [x] **中文 IME 靠右边界**：生产 Electron + Linux Fcitx 5 拼音在隔离 X11 显示器验证了第 93 列候选窗定位、两种选词和 PTY 实收，截图见[原生输入法证据](docs/e2e-baseline.md)。
- [x] **Linux 物理桌面 IME 签收**：用户已确认实际桌面验收通过。隔离 X11 的候选窗截图和 PTY 字节另见行为基线。

- [x] **本地 Quick Open 独立 MP4 回归**：改用真实短片后，已验证视频尺寸、播放进度、暂停与跳转；Remote Node 播放仍在步骤 3 单独验收。

#### 3. 完成约定的文件工作流与视觉统一
- [x] **统一选中与焦点指示条**：侧栏 Session、活动 Tab 和焦点分屏标题栏使用 2px 实心纯色条。`solid focus indicators` 回归切换终端与文件分屏，检查三处颜色并保存两张截图。
- [x] **本地文件右键动作**：文件树与文件 Tab 均支持「在文件管理器中显示并选中」「用默认应用打开」「复制相对路径」「复制绝对路径」。针对被右键的文件，相对路径以所属 Session 工作目录为基准；仅当路径属于桌面本机才允许原生打开；远端 Hub 的 Local Session 也不是桌面本机。
- [x] **静态 HTML 画廊预览**：打开 `index.html` 默认隔离渲染，可切源码，相对样式与截图可加载；不执行任意项目脚本，不做 Dev Server 浏览器。用真实画廊在本地与 Remote Node 验收。
- [x] **独立视频文件预览**：本地 Quick Open 和 Docker Remote Node 文件树均已用真实 MP4 验证播放、暂停和跳转。远端回归还检查播放前解码的首帧、Hub 转发的 Range 字节和不支持编码时的提示。

#### 4. 最后一关：全项目架构评估、精简重构与 Phase 2 准入（[ADR 0005](docs/adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md)）
- [x] **启动条件**：先完成并验收本轮约定的修复和功能（步骤 1–3），记录 Web、Electron、SSH、Remote Node 基线及 Linux 真机 IME 结果，再开展整体重构。
- [x] **评估整个项目，而非只拆前端状态**：已完成工作台与桌面壳、终端/编辑器集成、Hub/`NodeCore`、v4 协议与 Dedicated SQLite Worker、以及构建/测试/CI/静态 `musl` 发布链路全面评估（[phase2-architecture-refactor-plan.md](docs/phase2-architecture-refactor-plan.md)）。
- [x] **选方案并实施**：已在 Waves 0–5 落地 `PROTOCOL_VERSION = 4`、`NodeCore` + SSH 自动引导 `harbor-node`、`SafePath` 边界、6 个 Zustand Store 与按需加载（首屏 JS `< 1.1 MB`）、组件与 CSS `@layer` 拆分，以及无状态污染的隔离 E2E 与全量 CI。
- [ ] **退出条件**：已完成 Web（拆分 `*-workbench.spec.ts`）、`ime-right-edge`、`electron`、`node`、`remote` 全套自动化基线、UI 画廊与文档同步（[protocol.md](docs/protocol.md)、[HANDOFF.md](docs/HANDOFF.md)）；**待签收确认**：本次终端 hook 拆分后的 Linux 物理桌面真机 IME 复核，以及 GitHub Actions `ubuntu-latest` 上真实 `x86_64-unknown-linux-musl` 构建与 SSH 部署冒烟。
- [x] **`agy` CLI（及全屏 TUI）resize 渲染错乱与切 Tab 闪烁**（归入 Wave 3 同步解决）：
  - **现象**：`agy` CLI 在拖拽分屏或侧边栏调整宽度时出现错行、边框撕裂与残影，切换工作区 Tab 回到 `agy` 时伴随整屏闪烁。
  - **根因**：
    1. [TerminalPane.tsx](apps/web/src/components/TerminalPane.tsx) 首次订阅后 450ms 内无条件拦截 `TERMINAL_QUERY_REPLY_RE`（包含 DECRPM `$y`、DA1、DSR、OSC 10/11 回复），吞掉新建 `agy` 会话启动期探测 Mode 2026（`ESC[?2026$p`）同步输出的终端回复；
    2. `ResizeObserver` 在每帧 rAF 内直接发送 `sendPtyResize`（约 60Hz `SIGWINCH`），前端 `term.resize()` reflow 与旧宽度 ANSI 输出帧（叠加 `transport/ws.rs` 4ms 合并窗口）产生竞态；
    3. [terminalFit.ts](apps/web/src/utils/terminalFit.ts) 在滚动条刚显现或从 `display: none` 恢复时宽度估算在 `0 -> 10px` 与 `measured + 2` 间跳变，触发差 1 列的多余 resize；后端 [pty.rs](crates/harbor-daemon/src/pty.rs) 在 `in_alt_screen && prev_size == (cols, rows)` 时同瞬间连做 `rows - 1 -> rows` 假抖动，且原 `detect_alt_screen_transition` 跨 `read()` 块切割会漏检；
    4. 切换 Tab 或焦点时 `TerminalPane.tsx` 将 `visible` 与 `focused` 耦合在同一 effect 中重复执行 `fitAndResize(true)`，且 [WorkbenchStage.tsx](apps/web/src/components/WorkbenchStage.tsx) 的 `parkingRef` 使用 `display: none` 停靠未激活终端，导致尺寸归零并重置 `scrollTop`。
  - **修复与验收**：基于服务端 `PtySync` + `term.write(snapshot, callback)` 精确替代 450ms 盲拦；前端 `sendPtyResize` 增加 100ms 尾沿防抖并稳定缓存滚动条宽度估算；拆分 `visible`/`focused` effect，隐藏停靠改为保布局的 `visibility: hidden` + 固定宽高 + `scrollTop` 恢复；后端改用 `vte` 状态机精确追踪 alt-screen 并移除同尺寸 `rows - 1` 假抖动。验收覆盖 DECRPM 回复不被吞、切 Tab 不重发 `SIGWINCH` 及拖拽防抖。

##### Daemon / 前端职责整理（按实施顺序）

依据 [ADR 0004](docs/adr/0004-daemon-frontend-responsibilities.md)。Project 可为空，文件与 Git 操作继续使用 Session 绑定的节点与工作目录。

- [x] **1. 字体完全归前端。** 由渲染设备提供字体候选与手填回退，前端保存偏好；已移除前端对 `/api/fonts` 的依赖及 daemon 字体扫描，并按已安装字体/建议字体分开展示。
- [x] **2. 按资源刷新。** 初连、重连在 `Hello` 握手确认后完整同步并串行 coalescing；收到 `projects_changed` / `sessions_changed` / `nodes_changed` 按资源精准刷新。
- [x] **3. 由 daemon 表达 Session 能力。** `PROTOCOL_VERSION = 4` 在 `SessionSummary` 中强制返回 `capabilities`（`fs_list`/`fs_read`/`fs_write`/`fs_raw`/`fs_search`/`paste_image`/`git`/`forwards`）与解耦的 `forward_ssh_host`，前后端统一校验并展示。

### 非阻塞需求（不自动追加为 Phase 2 门槛）

实施分批见[状态调研、协议草案与验收表](docs/agent-state-and-workbench-icons.md)：菜单独立交付；OSC 解析和普通 I/O 覆盖显式状态分别修复；新状态协议与 Session 能力表达一起评审，按资源刷新可先行。三家 CLI 的全场景采样按能力逐项补齐。

- [x] **统一 Harbor 前端图标，补齐 Project、侧栏 Session 和终端右键菜单，核对已有 Tab 图标**（验收反馈 #14、#15）。以现有文件／文件夹及其菜单的 Lucide 线性图标为基准，统一前端控件图标的尺寸、线宽和对齐；同一动作跨入口复用同一图标。Project 菜单补齐新建 Session、置顶、重命名、归档、删除等动作，并将「Change Icon…」已有图标移到左侧图标列。终端菜单为复制、粘贴、清空、查找、向右／向下分屏和导出日志配图标。验收时对照文件菜单检查图标列、文字及右侧快捷键对齐，覆盖禁用态和删除态。Project 自定义图标属于项目数据，排除在此次 UI 图标统一范围之外。
- [x] **复核 Agent TUI 状态检测与映射。** 记录不同 Agent 在执行、单轮完成后等待下一条指令、执行中请求用户输入、等待审批、进程正常退出或异常退出时的真实轨迹。对照原生 hook、终端 OSC、输出静默和 PTY 退出信号，标出哪些状态可可靠区分、哪些只能推断。用真实场景复核状态转移，尤其检查长时间静默、完成后继续下一轮和退出码。
- [x] **统一状态图标与动效。** 在前端图标规范中补上 Agent 状态图标，定义各状态的图形、何时启动或停止动画，以及减少动态效果时的静态表达。对照同一 Session 在侧栏、Tab 和状态视图中的表现，检查用户能否在无动画、无颜色提示时辨认状态。
- [x] **设计状态与信息展示。** 根据用户需要做的判断（是否仍在运行、是否轮到我处理、如何结束）梳理各视图的信息层级。用前台和后台 Session 样例评审侧栏、Tab、详情与通知分别展示哪些信息，哪些只需按需查看；覆盖完成、请求输入、等待审批与异常退出。daemon 提供状态事实，前端决定文案、布局和提醒方式。
- [ ] **按版本补采供应商信号。** 对三个 CLI 分别验证真实工具审批、模型主动提问、取消和异常，保留缺少可靠信号的降级展示。已有两轮和首次设置的样本见调研表。
- [x] **工作台 UI 字体族**。在现有独立 UI 字号设置（11–18 px）旁支持指定 font family。侧栏、Tab 和菜单即时预览字体与字号，重启后保留并可恢复默认；终端与代码字体继续单独控制。
- [x] **统一右键菜单样式与动作图标**。文件树、文件 Tab 和文件夹菜单沿用同一套线性动作图标，为定位、打开、复制相对路径和绝对路径配图标并保留文字标签；统一图标列、文字对齐、间距、悬停与键盘焦点，随 UI 字号缩放。
- [x] **文件树支持文件夹右键菜单**。对被右击的目录提供复制相对路径、复制绝对路径；属于桌面本机的目录可在文件管理器中打开。核对折叠和展开的目录都能操作，且不会误用当前选中的文件路径。
- [x] **统一 Git Diff 工具栏与批注输入区样式**（验收截图 #11 黄框）。`Unstaged / Staged`、`Unified / Split` 沿用工作台分段控件；`Annotate`、`To TUI` 及批注框的 `Add / Cancel` 统一按钮高度、图标对齐、间距与焦点样式。核对窄分屏下输入框和操作按钮均可用。
- [x] **Git Diff 大段增删的可读性**。连续整行新增或删除时保留语法色，用低对比行底和行号槽的 `+` / `−` 标记；仅对同一行修改前后的差异片段加深底色。用连续新增、连续删除和单词替换三种样例，在 Unified / Split 中核对实际渲染。
- [x] **SSH Host 默认工作目录**。新建 Project 和 Session 时默认填写 `~/`。终端与 SFTP 使用远端登录用户的 home，本地路径与 SSH 路径分别保存，用户指定的远端工作目录优先。
- [x] **Claude Code 完成提示**。Harbor 的 Claude 预设在启动和恢复时注册进程级 Stop hook。已验证连续两轮各提示一次，PTY 静默进入 `idle` 不触发完成提示。
- [x] **记住 Project 视图**。按 Hub 和 Project 保存折叠状态；双 Hub 回归验证切换只恢复打开的 Tab，关闭最后一个 Tab 刷新后仍为空。显式重开可接回原来的 Shell。
- [x] **独立调节工作台 UI 字号**：在设置中调节侧栏、Tab、菜单等界面文字大小，即时预览、重启后保留并可恢复默认；不改变终端字号，不用整页 Zoom 代替。
- [x] **Markdown `sequenceDiagram` 实际文档验收**。实际文档的 Preview 显示 5 个参与者和 8 条消息，Source 全文与原文件一致，切回 Preview 后仍正常显示。
- [x] **Mermaid 时序图预览**。Markdown Preview 按需渲染 `sequenceDiagram`，Source 保留原文。回归检查参与者、消息箭头、外部请求隔离与错误回退。

---

## Phase 2（侵入式 Agent CLI 改造 · Hook · 精确 Resume · 多机与协同编排）

> 原规划或讨论中需要向外部 Agent CLI（`claude`、`codex`、`agy` 等）注入配置/Hook 或依赖其内部会话格式的改造，全部集中在此阶段推进：

- [ ] **注意力分配（Phase 2 重点）：把每个 Session 当作一个 IM 联系人。** States 跨 Project 展示联系人：列表直接说明谁在等我、在等什么、等了多久，区分待输入与未读结果。打开联系人可看相关线程和事件、跳回原 TUI；读过消息不等于已处理请求。沿用现有 Session 状态，不另建收件箱或状态机。保留从 States 新建群聊、不必先选 Project 的入口。
- [ ] **后台 Session 快速预览**：从联系人或侧栏只读查看最近输出，再决定是否打开。验收：预览另一个 Session 不切换当前工作区、不抢焦点、不发送输入或改变 PTY 尺寸。
- [ ] **Git Diff 易用性**：在现有 Staged / Unstaged、Unified / Split 上补充简单的查找和修改块跳转，可切换忽略空白；默认仍直接展示实际变更。不做 Reviewed 标记、审阅进度、上次审阅或逐轮 Agent 对比，也不增加 PR 专用流程。
- [ ] **文件批注：把修改意见一次发给 Agent。** 在文件、源码行或 Diff 上逐处说明怎么改；允许对整份文件留言（包括 Markdown），也可给这批意见写一条可选总评。沿用任务草稿保存跨文件批注和终端摘录，不另建 Review 系统。发送前显示来源和目标 Session，确认后一次投递；刷新或投递失败均不丢草稿，单次 `To TUI` 仍可用。
- [ ] **预览文件自动刷新**：Agent 或外部工具修改已打开的文件后，更新对应 Tab，保留阅读位置和批注；原文变化导致批注无法定位时保留内容并提示，不静默贴到其他行。本地有未保存编辑时提示外部变化，不覆盖草稿。多方案、多图片继续用已有 Tab 分屏，不新增比较器。
- [ ] **人工发起的跨 Agent 交接（Handoff，Phase 2）**：用户确认目标、已验证结论、未决问题和随附材料后交给目标 Session；区分工作树变更与 Agent 自身历史，不把交接等同于精确 Resume。
- [ ] **轻量无感 Hook 与 `agent_session_id` 动态追踪 / 精确 Resume**
  - 区分 `shell` 与具体 `agent_cli` Session 类型，并增加可选的 `agent_session_id` 字段。
  - 通过轻量不污染全局的 Hook 入口（`harbor hook --ingest` / 会话级配置注入）+ `/proc/<pid>/fd` + `OSC 7501` 捕捉 `/clear`、`/resume` 带来的内部会话 ID 切换，实现带精确 ID 的一键 Resume（如 `agy --resume <id>`、`claude --resume <id>`、`codex resume <id>`）。
  - Settings 提供 Agent CLI 探测与一键模板安装/卸载向导。
- [ ] **零侵入 Daemon 调度总线与父子任务编排（CLI + MCP）**
  - 补全 `harbor msg send`、`harbor spawn`、`harbor mcp` 本地 MCP Server 与基于状态信箱的安全唤醒。
  - 前端呈现父子会话层级树、任务卡片与全局调度状态。
- [ ] **远端 Node 自动部署与轻量 Git Worktree 派生**
  - 支持远端自动探测/部署同版本 `harbor-daemon --mode node`；支持从“新建 Session”快速 `git worktree add` 派生隔离工作区并在审阅后安全清理。
