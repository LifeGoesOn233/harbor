# Harbor — 产品与架构设计文档

> 本文档沉淀 **Harbor** 长期演进的顶层架构、核心领域模型、四段式交互规范、技术栈选型与分阶段 MVP 路线图。

---

## 1. 产品定位与设计原则

### 1.1 一句话定位
**Harbor** 是一款面向 **Linux / macOS**、以 **TUI Coding Agents（Claude Code、Codex CLI、Agy CLI 等）为核心主角**、原生兼容**单仓与多仓 Bare Repo Pool Worktree**、统一**本地开发与零侵入自动引导 SSH Node 远程查看/执行/部署**的轻量级桌面 ADE（Agent Development Environment）。

### 1.2 六条核心原则
1. **Agent-First（主角反转）**：TUI Agent 终端永远占据中心主舞台；文件树、代码预览、多仓 Diff 审阅围绕 Agent 形成反馈闭环，而非把 Agent 塞进编辑器的角落。
2. **Layout-Agnostic（零约束项目目录）**：Project 是可为空的逻辑分组。Session 绑定节点与工作目录，支持任意目录结构——普通单仓、多仓目录、Bare Repo Pool Worktree 组合目录、甚至非 Git 目录全部开箱即用。
3. **Daemon 与 UI 彻底解耦**：daemon 负责数据和操作，前端负责交互和呈现。daemon 持有 PTY 与共享状态，前端通过 6 个 Zustand Store 管理交互投影与本机外观/布局偏好。接口设计见 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md)、[ADR 0005](adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md) 与 [ADR 0006](adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md)。关闭、崩溃或热更新 UI 绝不中断任何运行中的 TUI Agent。
4. **Remote 自动引导、零预装扩展**：标准 SSH 工作区通过本地 OpenSSH（直接复用 `~/.ssh/config` 与 SSH Agent）自动探测并在远端 `$HOME/.local/share/harbor/` 引导单二进制 `harbor-daemon --mode node`（经 `ssh -N -L` 控制隧道接入），使 SSH 与常驻 `RemoteDaemon` 共享完整能力；同时解耦 `forward_ssh_host` 支持 HTTP Node 经独立 SSH 宿主做端口转发。
5. **统一 `NodeCore` 与 `SafePath` 边界**：本地与远端 Node 共享同一套 `NodeCore` 执行核心、`WorkspaceFs` Trait（含根目录句柄约束与 `SafePath`）与多仓 Git 引擎，保证文件预览、编辑、搜索与 Git 操作一致。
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
- **Optional Preview Stage（按需加载的审阅画布，`Cmd/Ctrl+E`）**：默认在纯跑 Agent 时不预加载预览器与编辑器代码块（首屏 JS 保持 `< 1.1 MB`），点击右侧文件树、Git 变更、搜索结果或 `Quick Open` 时按需加载 `PreviewStage`、`CodeMirror 6`（`@codemirror/merge` 结构化 Diff 与 Git gutter）、`highlight.js/lib/core` Markdown（含隔离 Mermaid 时序图渲染）、PDF/MP4/音频与 JSON/CSV 专用视图。
4. **右侧边栏（当前 Session 工作目录浏览器，`Cmd/Ctrl+J`）**：
   - 顶部内置 **Environment Switcher**（一键在 `Local` 与各个 `Remote Target` 之间切换）；
   - 切到 `Local` 时展示本地多仓文件树、多仓 Git Changes（按 Repo 分组，支持 `+ Worktree`、Stage/Commit/切换分支）、`ripgrep` 全局搜索；
   - 切到某个 `Remote Target` 时，同一套 UI 通过自动引导的 `NodeCore` 切换为远端文件树、多仓 Git 状态、全文搜索、远端日志快捷入口、预设部署命令与 SSH 端口转发开关。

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
        React["React 19 + TypeScript + Vite + 6 Zustand Stores"]
        TermUI["终端视图 (xterm.js 按需 WebGL + DOM + Hooks)"]
        PreviewUI["按需预览与审阅 (CodeMirror 6 + Merge + Markdown)"]
        Desktop --> React
        React --> TermUI
        React --> PreviewUI
    end

    subgraph IPC["本地解耦通信层 (PROTOCOL_VERSION = 5, ts-rs 导出)"]
        RPC["HTTP / JSON REST (控制面: 项目/会话/文件/Git/转发/History)"]
        WS["yawc Binary WS (permessage-deflate + 信用流控 + PtySync 快照)"]
        HookAPI["Local Hook Callback (接收 CLI Agent 状态事件)"]
    end

    subgraph Daemon["独立常驻 Rust 后端 (harbor-daemon: Hub / NodeCore)"]
        Axum["Axum + Tokio + Bearer Node Auth"]
        NodeCore["NodeCore (PTY + WorkspaceFs/SafePath + Multi-Repo Git)"]
        SshBoot["SshBootstrap & Tunnel Manager (ssh -N -L)"]
        Sqlite["SQLite Dedicated Worker (WAL + FK)"]

        Axum --> NodeCore
        Axum --> SshBoot
        Axum --> Sqlite
    end

    subgraph External["外部运行时"]
        CLIs["本地/远端 TUI Agent CLIs (claude / codex / agy / shell)"]
        BareRepos["~/ws/git-repos/*.git & ~/ws/projects/*"]
        RemoteHost["远程 Linux / macOS 服务器 (自动引导 harbor-node 或直连 Node)"]
    end

    React <--> RPC
    TermUI <--> WS
    RPC <--> Axum
    WS <--> Axum
    CLIs -. "Hooks / OSC 7501" .-> HookAPI
    HookAPI --> NodeCore
    NodeCore <--> CLIs
    NodeCore <--> BareRepos
    SshBoot <-->|"Control Tunnel + Port Forward"| RemoteHost
```

### 4.2 关键技术子系统设计

#### A. 独立常驻 Daemon 与 PTY 保活
- 桌面端启动时检查本地 `harbor-daemon` 是否已在运行（通过 `daemon.json` 与 `/api/health` 健康检查）；若未运行则以 detached 子进程方式拉起。
- `PtyManager` 为每个会话维护独立的 POSIX PTY（`portable-pty`）、单线程 `libghostty-vt` Shadow VT Actor（`10 MiB` 干净历史与 `?1049h`/`DECSCUSR`/`?2026` 状态跟踪）以及 `512 KiB` 有界增量环（`RawDeltaRing`）。
- 客户端冷重连或页面刷新时，直接下发压缩后的紧凑 VT 状态快照（`≤ 1,000` 行，在线运行期间终端保留 `scrollback: 10000`）；同窗 WS 闪断通过 `from_offset` 增量续传；完整历史由 `/api/sessions/{id}/history` 配合终端右键 **`Open Full History`** 在只读 CodeMirror Tab 打开。
- **二进制 WebSocket 帧约定**：详见 [protocol.md](protocol.md)（`0x01` PtyOutput、`0x02` PtyInput、`0x03` PtyResize；控制与状态事件走 Text JSON 帧）。

#### B. 三层 TUI Agent 状态感知（`PROTOCOL_VERSION = 5`）
为了在左侧边栏精准显示每个 Agent 的状态，采用三层递进策略并由执行拥有者维护强制 `SessionFacts`（含 `generation`、单调 `seq`、`ProcessState`、`TurnState`、`last_turn_outcome`）与 `TurnTransition` 事件流：
1. **L1（最精准，原生 Hook）**：本地与 Harbor Node PTY 启动时注入 `HARBOR_SESSION_ID`、`HARBOR_GENERATION` 与 `HARBOR_HOOK_URL`，CLI 或 Wrapper 调用 `harbor hook` / `POST /api/hooks/agent`（强制校验当前 `generation`）精准上报 `working`、`approval`、`needs_input`、`blocked`、`idle`、`ended`。
2. **L2（标准终端协议）**：在服务端通过 `vte::Parser` 旁路解析 PTY 输出流中的 `OSC` 序列（`OSC 9`、`OSC 777;notify` 与 `OSC 7501` 状态协议）。
3. **L3（通用兜底）**：记录活跃输入/输出时间窗口用于活动指示；普通输出静默或 exit 不会伪造语义状态跃迁，未适配 Shell 的 `turn` 保持 `unknown` 直至进程 `exited(code)` 或显式 `stopped`。

#### C. 统一 `NodeCore` 与零预装 SSH Auto-Bootstrapped Node
后端以统一的 `NodeCore`（`crates/harbor-daemon/src/node_core.rs`）+ `SafePath` 根目录句柄约束执行所有 Workspace 与 PTY 操作：
- **核心边界**：`LocalWorkspaceFs`（openat/根目录句柄防穿越）与并发多仓 Git 引擎由 Hub 本机和 headless `--mode node` 共同运行，确保文件读写、Quick Open、`rg` 搜索、结构化 Diff 与行级状态完全一致；
- **SSH 自动引导 (`crates/harbor-daemon/src/hub/ssh_bootstrap.rs`)**：连接 `ssh:<ssh_host>` 时通过标准 OpenSSH 复用用户 `~/.ssh/config`（`ProxyJump`、`IdentityFile`、Agent），探测远端 OS/架构后按需上传兼容版本 `harbor-daemon`（优先静态 Linux `musl` 包），经 stdin 交付 `0600` Bearer Token 并在远端原子锁内拉起后台 `--mode node`（支持 `--idle-shutdown-secs` / `--orphan-timeout-secs` 自动退出与 Hub 重启保活），再通过 `ssh -N -L` 控制隧道连接 `/node/*`；
- **解耦转发宿主**：`forward_ssh_host` 与执行 `node` 独立配置，使通过隧道或直连的 `RemoteDaemon` 也可按需绑定 SSH 宿主启动端口转发（裸 HTTP Node 保持 `capabilities.forwards = false`）。

#### D. 多仓 Git 与 Bare Repo Pool 引擎
- **混合实现策略**：
  - 写操作与复杂 Worktree 管理（`clone --bare`、`fetch --all --prune`、`worktree add/remove`、`commit`、`push`）直接调用系统 `git` CLI，确保 100% 兼容用户的 SSH 凭证、GPG 签名、Git Hooks 与 LFS；
  - 高频只读操作（批量并发扫描多仓 `git status --porcelain=v2`、生成结构化 `diff` 并为未跟踪文件合成 unified diff、解析 `.git` 指针与 `commondir` 溯源 bare repo）由 `harbor-core` 并发调度执行。

### 4.3 技术栈清单

| 层级 | 选型 | 理由 |
| :--- | :--- | :--- |
| **后端运行时** | Rust（Edition 2024）+ `tokio` + `axum` + `yawc` | 高并发、低内存、强类型、`permessage-deflate` WS 压缩、Linux/macOS 单二进制分发 |
| **PTY & 终端解析** | `portable-pty` + `ghostty-vt` (`libghostty-vt 1.0.1`) + `vte` | POSIX PTY 稳定控制、Shadow VT 原子快照（`PtySync`）+ `512 KiB` 游标续传 + `vte` OSC 7501 旁路解析 |
| **零预装 SSH Node** | OpenSSH (`ControlMaster` + `ssh -N -L`) + `harbor-daemon --mode node` | 完整继承用户 `ProxyJump`/Agent/密钥配置，自动引导 `NodeCore` 获得完整文件/Git/Hook/保活能力 |
| **本地存储与搜索** | `rusqlite`（Dedicated Worker + WAL + FK）+ `toml` + `rg` 回退搜索 | 本地优先、零外部数据库依赖、线程隔离防锁争用 |
| **跨语言类型桥** | `ts-rs` | Rust `#[derive(TS)]` 自动生成 TS 类型，前后端零漂移 |
| **桌面壳** | 极薄无边框 Electron（Chromium + V8） | Linux/Windows 无边框自绘标题栏 + macOS `hiddenInset` + `webFrame` 缩放，规避 Linux WebKitGTK 渲染短板（见 [ADR 0002](adr/0002-electron-desktop-shell.md) 与 [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)） |
| **前端框架** | React 19 + TypeScript + Vite + Zustand Stores + CSS `@layer` | 遵循 [DESIGN.md](DESIGN.md) 与 [ADR 0005](adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md)，首屏 JS `< 1.1 MB` |
| **前端终端渲染** | `@xterm/xterm`（按需 `@xterm/addon-webgl` + DOM 降级 + 本机字体探测） | 拖动期冻结并松手 `0ms` 同步提交、OS 缩放 `150ms` 尾沿防抖、按会话 `PtyAck` 信用回执、`rAF` 合并写入与图集刷新 |
| **代码与 Diff 预览** | 按需 `CodeMirror 6`（`@codemirror/merge`）+ `highlight.js/lib/core` | 首屏零负载，按视图动态分包 + `ChunkErrorBoundary` 局部恢复，承载结构化行内 Diff、轻编辑、隔离 Mermaid 时序图与富媒体预览 |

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
│   └── adr/                      # 架构决策记录 (ADR 0001–0005)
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

### v0.2.0 / v0.2.1 与 Gate 4 架构重构（Waves 0–5）
- **前端交互与预览/Bare Repo Pool（`v0.2.0`/`v0.2.1`）**：多预览 Tab、CodeMirror 6 编辑与 `@codemirror/merge` 结构化 Diff、Diff 行级批注 → Bracketed Paste、`grep-searcher` 跨仓搜索、Markdown/SVG/JSON/CSV/多媒体 Range 预览、Bare Repo Pool 与项目自定义图标；
- **Gate 4 终端冷重连与压缩传输加固（`PROTOCOL_VERSION = 5`，见 [ADR 0006](adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md)）**：`libghostty-vt` Shadow VT Actor、`yawc` `permessage-deflate` 与 3 通道优先级/信用流控、方案 2A（`1,000` 行冷重连快照 + `Open Full History`）、分屏拖拽冻结与零多余 `SIGWINCH`、macOS 链接提示与 CI/Release Zig `0.17.1` 工具链集成。

### Phase 2（`v0.3`）：零侵入 Daemon 调度中枢与协同编排
- 注意力分配（States 跨项目联系人视图与快速只读预览）、跨文件任务草稿与文件批注汇总、预览文件自动刷新与 Git Diff 导航增强；
- 轻量 Agent CLI Hook 与 `agent_session_id` 动态追踪 / 精确 Resume；
- `harbor` CLI / `harbor mcp` 互联总线与状态信箱安全唤醒、父子任务派发、Git Worktree 快捷派生。

### Phase 3（`v0.4+`）：协同体验跃迁
- **统一协作群（Channel）**：跨项目/跨机器聚合多 Agent 会话协作；
- **内置浏览器（Electron `WebContentsView`）** 与 **协议生态扩展（ACP）**。
