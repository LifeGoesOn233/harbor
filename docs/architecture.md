# Harbor — 产品与架构设计文档

> 本文档沉淀 **Harbor** 长期演进的顶层架构、核心领域模型、四段式交互规范、技术栈选型与分阶段 MVP 路线图。

---

## 1. 产品定位与设计原则

### 1.1 一句话定位
**Harbor** 是一款面向 **Linux / macOS**、以 **TUI Coding Agents（Claude Code、Codex CLI、Agy CLI 等）为核心主角**、原生兼容**单仓与多仓 Bare Repo Pool Worktree**、统一**本地开发与零侵入 SSH/SFTP 远程查看/部署**的轻量级桌面 ADE（Agent Development Environment）。

### 1.2 六条核心原则
1. **Agent-First（主角反转）**：TUI Agent 终端永远占据中心主舞台；文件树、代码预览、多仓 Diff 审阅围绕 Agent 形成反馈闭环，而非把 Agent 塞进编辑器的角落。
2. **Layout-Agnostic（零约束项目目录）**：Project 是可为空的逻辑分组。Session 绑定节点与工作目录，支持任意目录结构——普通单仓、多仓目录、Bare Repo Pool Worktree 组合目录、甚至非 Git 目录全部开箱即用。
3. **Daemon 与 UI 彻底解耦**：daemon 负责数据和操作，前端负责交互和呈现。daemon 持有 PTY 与共享状态，前端保存本机外观和布局偏好。接口设计见 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md)。关闭、崩溃或热更新 UI 绝不中断任何运行中的 TUI Agent。
4. **Remote 渐进式零侵入**：远程默认走纯标准 **SSH + SFTP**（直接复用 `~/.ssh/config` 与 SSH Agent），**远端无需安装任何 Daemon**，优先满足远端文件查看、日志排查、部署运行与端口转发；架构上为未来可选 Remote Daemon 预留平滑扩展口。
5. **统一驱动抽象**：本地文件系统与远端 SFTP 共享同一套 `WorkspaceFs` Trait，本地文件与远端文件复用完全一致的文件树与预览窗口。
6. **Review-to-Agent 闭环**：在代码预览、多仓 Diff 或远端日志中选定内容或写下行级批注，一键通过终端 **Bracketed Paste** 注入指定 TUI Agent，避免手工复制粘贴。

---

## 2. 核心领域模型与数据规范

### 2.1 实体关系图

```mermaid
erDiagram
    REPO_POOL ||--o{ BARE_REPO : "contains (optional)"
    SESSION ||--o{ GIT_REPO_REF : "auto-discovers (0..N)"
    BARE_REPO ||--o{ GIT_REPO_REF : "backs worktree"
    PROJECT ||--o{ REMOTE_TARGET : "attaches (0..K)"
    PROJECT ||--o{ SESSION : "runs (0..L)"
    REMOTE_TARGET ||--o{ SESSION : "hosts ssh shell"

    REPO_POOL {
        string id
        string root_path
    }
    BARE_REPO {
        string id
        string name
        string git_dir
        string default_branch
    }
    PROJECT {
        string id
        string name
        bool pinned
    }
    GIT_REPO_REF {
        string rel_path
        string branch
        bool is_worktree
        string bare_repo_path
    }
    REMOTE_TARGET {
        string id
        string name
        string ssh_host
        string remote_path
    }
    SESSION {
        string id
        string kind
        string harness_id
        string node_ref
        string root_path
        string state
    }
```

### 2.2 扁平化的两层模型（`Project → Session`，不套娃）
> 注：最新演进路线详见 [roadmap.md](./roadmap.md)。`Project` 收敛为纯逻辑业务分组，`Session` 直接绑定 `<NodeRef, root_path>` 与 Explorer / Git / Port Forward，系统对 `root_path` 做轻量级自动探测（检查自身 `.git` 与一级子目录 `*/.git`），用同一套模型无缝兼容 4 种目录形态：

| 目录形态 | 示例路径 | 自动探测出的 `repos` | 行为表现 |
| :--- | :--- | :--- | :--- |
| **普通单仓** | `~/code/my-app/` | `["."]` | 标准单仓体验，零额外配置 |
| **普通多仓目录** | `~/code/suite/{web,api}/` | `["web", "api"]` | 文件树展示父目录，Git 面板按 Repo 分组 |
| **Bare Pool 多仓 Worktree** | `~/ws/projects/proj-a/{repo-a-wt,repo-b-wt}/` | `["repo-a-wt", "repo-b-wt"]` + 解析 `.git` 指针反查 `~/ws/git-repos/*.git` | 自动关联 Repo Pool，解锁一键挂载/卸载 Worktree 与全局 Fetch |
| **非 Git 目录** | `~/notes/` 或临时脚本目录 | `[]` | 文件预览、TUI Agent、Remote 均正常可用，仅折叠 Git 面板 |

> **单仓即 `repos.len() == 1` 的多仓特例**。当检测到某子目录 `.git` 是一个文本文件（内容为 `gitdir: /.../git-repos/repo-a.git/worktrees/...`）时，后端自动解析 `commondir` 并将其关联回全局 `RepoPool` 中的对应 Bare Repo。

### 2.3 配置与持久化分层
- **全局应用状态（SQLite：`~/.local/share/harbor/state.db` 或 macOS `~/Library/Application Support/harbor/state.db`）**：
  - 已注册的 `Projects` 列表、排序与置顶；
  - 全局 `RepoPool` 路径配置与缓存元数据；
  - `Agent Presets`（Claude Code / Codex / Agy CLI / 自定义 CLI 的启动命令、参数、恢复命令与 Hook 模板）；
  - Session 元数据与最近打开记录。
- **前端本机偏好**：字体、字号、面板与 Tab 布局由客户端保存。
- **可选工作目录声明配置（`<session_root>/.harbor.toml`，非强制）**：
  - 不存在时零报错，所有功能正常；
  - 存在时可声明该项目挂载的 `Remote Targets`、常用部署/构建命令、端口转发预设、额外链接的外部 Repo 路径（类 `.code-workspace`），便于纳入版本控制或跨机器同步。

```toml
# 示例：<session_root>/.harbor.toml（全部字段均可选）
name = "proj-a"

[[remotes]]
id = "gpu-dev"
name = "GPU Dev Box"
ssh_host = "gpu-dev"          # 直接复用 ~/.ssh/config 中的 Host 别名
remote_path = "/data/proj-a"

  [[remotes.forwards]]
  name = "API Preview"
  remote_port = 8080
  local_port = 18080

  [[remotes.commands]]
  name = "Deploy & Tail"
  cmd = "make deploy && journalctl -u proj-a -f"

[[commands]]
name = "Test All"
cmd = "cargo test"
```

---

## 3. 四段式 UI 交互设计

整体采用**四段式横向布局**，每栏均可拖拽调宽，其中“可选预览窗口”与左右边栏均支持快捷键一键折叠/展开：

```text
┌──────────────┬───────────────────────────┬──────────────────────────┬──────────────────┐
│  1. 左侧边栏  │    2. Agent TUI 主窗口     │   3. 可选预览窗口 (可折叠)  │   4. 右侧边栏     │
│  (导航与调度) │    (绝对主角，支持分屏)      │   (文件/Diff/日志/Web)     │  (当前上下文浏览)  │
├──────────────┼───────────────────────────┼──────────────────────────┼──────────────────┤
│ [Repo Pool]  │ [Claude] [Codex] [SSH] +  │ App.tsx  |  Diff(repo-a) │ Env: [Local ▾]   │
│              │                           │ ──────────────────────── │   ├ Local        │
│ ▼ proj-a  (2)│ $ claude                  │  12 | fn resolve_repo()  │   └ SSH: gpu-dev │
│   ● Claude   │ ⠋ Editing repo-a/src/...  │  13 | +  let git = ...   │ ──────────────── │
│   ◐ Codex    │                           │  14 |    [添加批注]       │ [Files][Git][搜] │
│   ▸ Agy      │ ───────────────────────── │                          │ ▼ repo-a-wt [main]│
│   ⚡ gpu-dev │ (支持水平/垂直分屏，同时   │  [一键发送批注给 Claude]  │   ▼ src/         │
│              │  盯着 2 个 Agent 或左边    │                          │     main.rs      │
│ ▶ proj-b     │  Agent + 右边 SSH 部署)    │  (点击右侧任意文件/Diff/  │ ▶ repo-b-wt [dev]│
│ ▶ my-app     │                           │   远端日志在此统一打开)    │ ──────────────── │
│              │                           │                          │ [快捷命令 / 端口] │
│ [+ Project]  │                           │                          │ ▶ Deploy & Tail  │
└──────────────┴───────────────────────────┴──────────────────────────┴──────────────────┘
```

### 3.1 各栏职责划分
1. **左侧边栏（全局指挥中心，`Cmd/Ctrl+B`）**：
   - 聚合所有 `Projects`，每个 Project 下平铺展示其活跃 `Sessions`（实时状态灯：`● Working`、`◐ Waiting Approval`、`✓ Done`、`○ Idle`、`✕ Exited`）以及挂载的 `Remote Targets`；
   - 提供 `Repo Pool` 快捷入口（管理 Bare Repos、批量 `fetch`、查看所有 Worktree 引用）。
2. **Agent TUI 主窗口（绝对核心）**：
   - 支持多 Tab 与水平/垂直 Split 分屏；
   - 既可以跑本地 TUI Agent（Claude Code / Codex / Agy CLI）和本地 Shell，也可以直接开某个 `Remote Target` 的 SSH 终端，方便左右对照“左边 Agent 改代码，右边 SSH 部署验证”。
3. **可选预览窗口（按需展开的审阅画布，`Cmd/Ctrl+E`）**：
   - 默认在纯跑 Agent 时可一键折叠（释放最大终端面积）；
   - 点击右侧文件树、Git 变更、搜索结果、远端日志或端口转发链接时自动展开；
   - 统一承载 5 类视图：**代码高亮/轻编辑**（`highlight.js` → 后续可升级 CodeMirror 6 / Monaco）、**多仓分组 Diff 审阅**（统一 Diff + 后续 `@pierre/diffs` 行级批注）、**Markdown / 图片 / SVG 预览**、**实时日志流（Tail）**、**端口转发 Web 预览**。
4. **右侧边栏（当前 Session 工作目录浏览器，`Cmd/Ctrl+J`）**：
   - 顶部内置 **Environment Switcher**（一键在 `Local` 与各个 `Remote Target` 之间切换）；
   - 切到 `Local` 时展示本地多仓文件树、多仓 Git Changes（按 Repo 分组，支持 `+ Worktree`、Stage/Commit/切换分支）、`ripgrep` 全局搜索；
   - 切到某个 `Remote Target` 时，同一套 UI 切换为 **SFTP 远端文件树**、远端日志快捷入口、预设部署命令与 SSH 端口转发开关。

### 3.2 关键联动闭环
- **文件/选区 → TUI**：在文件树点击引用或在预览器选中代码行范围，触发后以 **Bracketed Paste** 模式将 `@rel/path.rs#L12-L40` 插入当前聚焦的 TUI 输入框（多行不会误触发回车）。
- **Diff 批注 → TUI**：在多仓 Diff 视图对多处代码行留下 Review 批注，点击「发送到 Agent」即可汇总成带文件路径、行号与 diff 上下文的 Markdown 指令直接喂给 Claude / Codex / Agy。
- **远端日志 → 本地 TUI**：在远端 SSH 预览窗口选中一段报错日志，一键引用发给本地 TUI Agent 定位根因。
- **外部 IDE 逃生舱**：需要重度调试或 LSP 重构时，支持一键在 VS Code / Cursor / Zed 中打开当前 Session 工作目录或指定文件。

---

## 4. 系统架构与技术栈选型

### 4.1 总体架构图

```mermaid
flowchart TB
    subgraph Client["前端展示层 (apps/web + apps/desktop)"]
        Desktop["Electron 薄桌面壳 (macOS / Linux, 零 Node 原生插件)"]
        React["React 19 + TypeScript + Vite SPA"]
        TermUI["终端视图 (xterm.js WebGL / 后续可评估 ghostty-web)"]
        PreviewUI["预览与审阅 (highlight.js / CodeMirror 6 + Diff)"]
        Desktop --> React
        React --> TermUI
        React --> PreviewUI
    end

    subgraph IPC["本地解耦通信层 (ts-rs 自动生成 TS 类型)"]
        RPC["HTTP / JSON REST (控制面: 项目/文件/Git/SSH)"]
        WS["Binary WebSocket (数据面: 高频 PTY 字节流 & 状态推送)"]
        HookAPI["Local Hook Callback (接收 CLI Agent 状态事件)"]
    end

    subgraph Daemon["独立常驻 Rust 后端 (harbor-daemon)"]
        Axum["Axum + Tokio 运行时"]
        ProjectMgr["harbor-core: Project 探测 & RepoPool"]
        PtyMgr["PtyManager (POSIX PTY + 2 MiB 环形缓冲 + 状态机)"]
        GitEng["GitEngine (并发多仓 git status / diff / worktree)"]
        FsLocal["LocalWorkspaceFs (tokio::fs + notify + ripgrep)"]
        SshEng["SshEngine (russh + russh-sftp + PortForward)"]
        Store["SQLite (rusqlite) + .harbor.toml"]

        Axum --> ProjectMgr
        Axum --> PtyMgr
        Axum --> GitEng
        Axum --> FsLocal
        Axum --> SshEng
        ProjectMgr --> Store
    end

    subgraph External["外部运行时"]
        CLIs["本地 TUI Agent CLIs (claude / codex / agy / shell)"]
        BareRepos["~/ws/git-repos/*.git & ~/ws/projects/*"]
        RemoteHost["远程 Linux / GPU 服务器 (标准 sshd, 零侵入)"]
    end

    React <--> RPC
    TermUI <--> WS
    RPC <--> Axum
    WS <--> Axum
    CLIs -. "Hooks / OSC" .-> HookAPI
    HookAPI --> PtyMgr
    PtyMgr <--> CLIs
    GitEng <--> BareRepos
    FsLocal <--> BareRepos
    SshEng <-->|"SSH2 / SFTP / direct-tcpip"| RemoteHost
```

### 4.2 关键技术子系统设计

#### A. 独立常驻 Daemon 与 PTY 保活
- 桌面端启动时检查本地 `harbor-daemon` 是否已在运行（通过 `daemon.json` 与 `/api/health` 健康检查）；若未运行则以 detached 子进程方式拉起。
- `PtyManager` 为每个会话维护独立的 POSIX PTY（`portable-pty`）+ 内存滚动回放缓冲（当前为 2 MiB 原始 VT 输出）。
- 客户端关闭重连或浏览器刷新时，订阅指定 `session_id` 的 Binary WebSocket 即可瞬间回放缓冲区并无缝接管交互。
- **二进制 WebSocket 帧约定**：详见 [protocol.md](protocol.md)（`0x01` PtyOutput、`0x02` PtyInput、`0x03` PtyResize；控制与状态事件走 Text JSON 帧）。

#### B. 三层 TUI Agent 状态感知（已在 `v0.1.0` 实现）
为了在左侧边栏精准显示每个 Agent 的状态，采用三层递进策略：
1. **L1（最精准，原生 Hook）**：`harbor-daemon` 启动受管本地 Agent PTY 时自动注入环境变量 `HARBOR_SESSION_ID` 与 `HARBOR_HOOK_URL`，CLI 或 Wrapper 调用 `harbor hook` / `POST /api/hooks/agent` 精准上报 `working`、`waiting_approval`、`idle`、`done`。
2. **L2（标准终端协议）**：在服务端通过 `vte::Parser` 旁路解析 PTY 输出流中的 `OSC` 序列（`OSC 9`、`OSC 777;notify` 与 `OSC 7501` 状态协议）。
3. **L3（通用兜底）**：对任意未适配的 CLI，依据输出速率窗口（活跃输出 → `working`，静默超过 3 秒阈值 → `idle`）与进程退出码（`exited`）兜底。

#### C. 统一 `WorkspaceFs` Trait 与零侵入 SSH/SFTP
后端抽象统一的异步文件操作接口，使前端完全无感 Local 与 Remote 的差异：
- **核心 Trait**：`list_dir`、`read_file`（含 512 KiB UTF-8 边界安全截断与二进制检测）；后续扩展 `stat`、`write_file`、`tail_stream`（日志流式跟踪）、`search`；
- **Local 实现（已在 `v0.1.0` 实现）**：`LocalWorkspaceFs`（路径穿越防护 + 并发异步读取；后续集成 `notify` 与 `grep-searcher`）；
- **Remote 实现（已在 `v0.1.0` 实现）**：`SshWorkspaceFs`（基于系统 `ssh -T -s sftp` + OpenSSH `ControlMaster` 复用 + `russh-sftp` 解码），自动复用用户完整的 `~/.ssh/config`（`ProxyJump`、`IdentityFile`、`SSH_AUTH_SOCK` 等），并配合独立 foreground `ssh -N -L` 隧道与交互式 SSH PTY；
- **远期 L2 扩展口**：预留 `RuntimeDriver` Trait，未来如果某台远端主机需要常驻保活或运行远端 Agent，只需新增 `RemoteDaemonDriver`（直接把同一份 `harbor-daemon` 单二进制部署到远端即可），上层逻辑零改动。

#### D. 多仓 Git 与 Bare Repo Pool 引擎
- **混合实现策略**：
  - 写操作与复杂 Worktree 管理（`clone --bare`、`fetch --all --prune`、`worktree add/remove`、`commit`、`push`）直接调用系统 `git` CLI，确保 100% 兼容用户的 SSH 凭证、GPG 签名、Git Hooks 与 LFS；
  - 高频只读操作（批量并发扫描多仓 `git status --porcelain=v2`、生成结构化 `diff` 并为未跟踪文件合成 unified diff、解析 `.git` 指针与 `commondir` 溯源 bare repo）由 `harbor-core` 并发调度执行。

### 4.3 技术栈清单

| 层级 | 选型 | 理由 |
| :--- | :--- | :--- |
| **后端运行时** | Rust（Edition 2024）+ `tokio` + `axum` | 高并发、低内存、强类型、Linux/macOS 单二进制分发 |
| **PTY & 终端解析** | `portable-pty` + `vte` | POSIX PTY 稳定控制（含 Alt-Screen `SIGWINCH` 重绘）+ 轻量 OSC 旁路解析 |
| **零侵入 SSH/SFTP** | `ssh` (`ControlMaster`) + `russh-sftp` | 零入侵完整继承用户 OpenSSH `ProxyJump`/Agent/密钥配置 + SFTP 通道封装 |
| **本地存储与搜索** | `rusqlite` + `toml` +（Phase 3 引入 `notify` / `grep-searcher`） | 本地优先、零外部数据库依赖、ripgrep 级搜索速度 |
| **跨语言类型桥** | `ts-rs` | Rust `#[derive(TS)]` 自动生成 TS 类型，前后端零漂移 |
| **桌面壳** | 极薄无边框 Electron（Chromium + V8） | Linux/Windows 无边框自绘标题栏 + macOS `hiddenInset` + `webFrame` 缩放，规避 Linux WebKitGTK 渲染短板（见 [ADR 0002](adr/0002-electron-desktop-shell.md) 与 [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)） |
| **前端框架** | React 19 + TypeScript + Vite + **C3 暖炭浮岛设计系统** | 统一遵循 [DESIGN.md](DESIGN.md)（40px Activity Rail + 24px 状态栏 + `Cmd/Ctrl+K` 命令面板 + 96 DPI 清晰度修正） |
| **前端终端渲染** | `@xterm/xterm`（Safe WebGL 探测 + DOM 自动降级 + 自定义 Nerd Font） | 优先 `Maple Mono NF CN` 与硬件 WebGL，探测到软件/沙盒故障时无缝切回清晰 DOM 渲染 |
| **代码与 Diff 预览** | `highlight.js`（暖炭语法主题）+ 统一 Diff 视图（后续可升级 CodeMirror 6 + `@pierre/diffs`） | 启动快、体积小、平滑演进到行级 Diff 批注 |

---

## 5. Monorepo 仓库结构

单一 **GitHub Monorepo**（`Cargo Workspace` + `pnpm Workspace`），前后端原子提交与类型同步：

```text
harbor/
├── Cargo.toml                    # Rust Workspace 根配置
├── pnpm-workspace.yaml           # 前端 pnpm Workspace 根配置
├── justfile                      # 统一开发命令 (dev / typegen / build / test)
├── docs/
│   ├── architecture.md           # 本架构设计文档
│   ├── DESIGN.md                 # C3 暖炭浮岛视觉规范与字体/窗口标准
│   ├── protocol.md               # HTTP REST + Binary WS 协议规范
│   ├── roadmap.md                # 三阶段需求清单与 Hub/Node 演进路线
│   ├── HANDOFF.md                # 交接与本地续作指南
│   └── adr/                      # 架构决策记录 (ADR 0001–0003)
├── crates/
│   ├── harbor-protocol/          # 共享 DTO / 事件类型 + ts-rs 导出工具
│   ├── harbor-core/              # 纯领域逻辑: Project 探测 / Git / Fs Trait / Presets / .harbor.toml
│   ├── harbor-daemon/            # 常驻 Rust 后端二进制 (Axum + POSIX PTY + SQLite)
│   └── harbor-cli/               # 轻量 CLI 客户端 (供命令行与 Agent 反调 Harbor)
└── apps/
    ├── web/                      # React + TypeScript 前端 (可独立在浏览器运行/调试)
    │   └── src/generated/        # ts-rs 自动生成的类型文件 (禁止手改)
    └── desktop/                  # 极薄 Electron 壳子 (加载 apps/web + 自动拉起 daemon)
```

---

## 6. 分阶段实施路线图

> **完整需求清单与领域模型演进**：当前三阶段细化需求（Phase 1 高集成 ADE → Phase 2 零侵入调度中枢 → Phase 3 协作群/远程/内置浏览器）以及 `Project → Session` 两层模型与 `Hub / Node` 多机联邦架构，见 [roadmap.md](roadmap.md)。

遵循 **“尽早自举（Dogfooding）”** 原则，第一阶段尽快达到每天能用它来开发它自己的状态：

### Phase 0：工程底座搭建（已完成）
- 初始化 Cargo + pnpm Monorepo、`justfile`、CI、`harbor-protocol` 与 `ts-rs` 自动生成前端类型的流水线；
- 跑通 `harbor-daemon` 启停 + 桌面窗口连接 + 健康检查（Phase 1.5 起桌面壳收敛为极薄 Electron，见 [ADR 0002](adr/0002-electron-desktop-shell.md)）。

### Phase 1–2A/B（`v0.1.0` MVP，已完成）
- **后端**：Project 注册与单/多仓/Bare Worktree 自动探测、POSIX PTY 托管与 2 MiB 回放保活、Binary WS 终端流与 4 ms 合并、Bracketed Paste 注入接口、本地/远程统一 `WorkspaceFs`（Local FS + 零侵入 OpenSSH/SFTP + 端口转发）、并发多仓 Git Status & Diff 接口、三层 Agent 状态机（`harbor hook` + `vte` OSC + 3s Idle 看门狗）；
- **前端与桌面端**：极薄 Electron 桌面壳（支持原生桌面通知与点击聚焦）、Keep-Alive 终端池与 WebGL LRU 租约、四段式可拖拽布局、一键启动 Claude Code / Codex / Agy CLI / Shell / SSH、代码高亮预览与行选 `To TUI` 引用、多仓分组 Diff 查看（Unstaged / Staged 切换）；
- **工程与测试**：Playwright 全栈 E2E（Web + Docker Fake SSH + Electron）与 `pnpm capture:ui` 视觉出图画廊。

### 下一阶段（`v0.2.0`）：前端交互/视觉打磨 & Bare Repo Pool
- **前端重塑与性能优化**：按需重构组件结构、优化大文件/Diff 阅读器与代码块体积、完善全分辨率响应式布局；
- **Bare Repo Pool**：全局 `~/ws/git-repos/*.git` 管理面板与 API，支持 `clone --bare`、一键全局 `fetch --all --prune`、项目内 `+ Add Worktree from Pool` 与安全卸载清理。

### Phase 3（V0.3）：IDE 级审阅闭环与生产力增强
- Diff 行级批注一键通过 Bracketed Paste 发回活跃 TUI Agent；
- 远端日志选区快捷引用进本地 TUI；
- 集成 `grep-searcher`（ripgrep 内核）跨仓全文搜索、Markdown/图片/端口转发 Web 预览、外部 IDE 打开逃生舱；
- 完善 `harbor-cli`（支持让 Agent 在终端里调用 `harbor` 管理会话与打开预览）。

### Phase 4（远期扩展）
- **可选 Remote Daemon 模式**：复用 `harbor-daemon` 二进制按需部署到远端开发机，平滑支持远端持久化会话与远端 Agent；
- **协议与生态扩展**：接入 ACP（Agent Client Protocol）支持结构化会话视图、自定义主题与插件机制。
