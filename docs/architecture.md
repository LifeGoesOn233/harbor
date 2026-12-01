# Harbor — 产品与架构设计文档

---

## 1. 产品定位与设计原则

### 1.1 一句话定位
**Harbor** 是一款面向 **Linux / macOS**、以 **TUI Coding Agents（Claude Code、Codex CLI、Agy CLI 等）为核心主角**、原生兼容**单仓与多仓 Bare Repo Pool Worktree**、统一**本地开发与零侵入 SSH/SFTP 远程查看/部署**的轻量级桌面 ADE（Agent Development Environment）。

### 1.2 六条核心原则
1. **Agent-First（主角反转）**：TUI Agent 终端永远占据中心主舞台；文件树、代码预览、多仓 Diff 审阅围绕 Agent 形成反馈闭环，而非把 Agent 塞进编辑器的角落。
2. **Layout-Agnostic（零约束项目目录）**：一个 Project 本质上就是磁盘上的任意根目录，不强制目录结构——普通单仓、多仓目录、Bare Repo Pool Worktree 组合目录、甚至非 Git 目录全部开箱即用。
3. **Daemon 与 UI 彻底解耦**：后台常驻独立的 Rust Daemon（`harbor-daemon`）持有所有 PTY 进程与状态；前端（Tauri v2 + React/TS）只是薄客户端。关闭、崩溃或热更新 UI 绝不中断任何运行中的 TUI Agent。
4. **Remote 渐进式零侵入**：远程默认走纯标准 **SSH + SFTP**（直接复用 `~/.ssh/config` 与 SSH Agent），**远端无需安装任何 Daemon**，优先满足远端文件查看、日志排查、部署运行与端口转发；架构上为未来可选 Remote Daemon 预留平滑扩展口。
5. **统一驱动抽象**：本地文件系统与远端 SFTP 共享同一套 `WorkspaceFs` Trait，本地文件与远端文件复用完全一致的文件树与预览窗口。
6. **Review-to-Agent 闭环**：在代码预览、多仓 Diff 或远端日志中选定内容或写下行级批注，一键通过终端 **Bracketed Paste** 注入指定 TUI Agent，消除手工复制粘贴。

---

## 2. 核心领域模型与数据规范

### 2.1 实体关系图

```mermaid
erDiagram
    REPO_POOL ||--o{ BARE_REPO : "contains (optional)"
    PROJECT ||--o{ GIT_REPO_REF : "auto-discovers (0..N)"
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
        string root_path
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
        string cwd
        string state
    }
```

### 2.2 扁平化的项目与多仓抽象（不套娃）
每个 `Project` 本身就是一个本地工作区根目录 `root_path`，不再额外嵌套一层 `Workspace`。系统通过对 `root_path` 做轻量级自动探测（检查自身 `.git` 与一级子目录 `*/.git`），用同一套模型无缝兼容 4 种目录形态：

| 目录形态 | 示例路径 | 自动探测出的 `repos` | 行为表现 |
| :--- | :--- | :--- | :--- |
| **普通单仓** | `~/code/my-app/` | `["."]` | 标准单仓体验，零额外配置 |
| **普通多仓目录** | `~/code/suite/{web,api}/` | `["web", "api"]` | 文件树展示父目录，Git 面板按 Repo 分组 |
| **Bare Pool 多仓 Worktree** | `~/ws/projects/proj-a/{repo-a-wt,repo-b-wt}/` | `["repo-a-wt", "repo-b-wt"]` + 解析 `.git` 指针反查 `~/ws/git-repos/*.git` | 自动关联 Repo Pool，解锁一键挂载/卸载 Worktree 与全局 Fetch |
| **非 Git 目录** | `~/notes/` 或临时脚本目录 | `[]` | 文件预览、TUI Agent、Remote 均正常可用，仅折叠 Git 面板 |

**单仓即 `repos.len() == 1` 的多仓特例**。当检测到某子目录 `.git` 是一个文本文件（内容为 `gitdir: /.../git-repos/repo-a.git/worktrees/...`）时，后端自动将其反查关联回全局 `RepoPool` 中的对应 Bare Repo。

### 2.3 配置与持久化分层
- **全局应用状态（SQLite：`~/.local/share/harbor/state.db`）**：
  - 已注册的 `Projects` 列表、排序、置顶与 UI 面板状态；
  - 全局 `RepoPool` 路径配置与缓存元数据；
  - `Agent Presets`（Claude Code / Codex / Agy CLI / 自定义 CLI 的启动命令、参数、恢复命令与 Hook 模板）；
  - Session 元数据与最近打开记录。
- **可选项目级声明配置（`<project_root>/.harbor.toml`，非强制）**：
  - 不存在时零报错，所有功能正常；
  - 存在时可声明该项目挂载的 `Remote Targets`、常用部署/构建命令、端口转发预设、额外链接的外部 Repo 路径（类 `.code-workspace`）。

```toml
# 示例：<project_root>/.harbor.toml（全部字段均可选）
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

### 各栏职责划分
1. **左侧边栏（全局指挥中心，`Cmd/Ctrl+B`）**：聚合所有 `Projects`、活跃 `Sessions`（带实时状态灯 `Working / Waiting / Done / Idle / Exited`）、挂载的 `Remote Targets` 与全局 `Repo Pool` 入口。
2. **Agent TUI 主窗口（绝对核心）**：支持多 Tab 与水平/垂直 Split 分屏，同时承载本地 TUI Agent（Claude Code / Codex / Agy CLI / Shell）与远端 SSH 终端。
3. **可选预览窗口（可折叠审阅画布，`Cmd/Ctrl+E`）**：按需展开，统一承载代码预览/轻编辑、多仓分组 Diff 审阅（含行级批注）、Markdown/图片预览、远端实时日志流与端口转发 Web 预览。
4. **右侧边栏（当前上下文浏览器，`Cmd/Ctrl+J`）**：顶部带 **Environment Switcher**（一键切换 `Local` 与各个 `Remote Target`），统一展示文件树（本地/SFTP）、多仓 Git Changes、`ripgrep` 搜索、快捷部署命令与端口转发。

---

## 4. 系统架构与技术栈

```mermaid
flowchart TB
    subgraph Client["前端展示层 (apps/web + apps/desktop)"]
        Tauri["Tauri v2 薄桌面壳 (macOS / Linux)"]
        React["React + TypeScript + Vite SPA"]
        Tauri --> React
    end

    subgraph IPC["本地解耦通信层 (ts-rs 自动生成 TS 类型)"]
        RPC["HTTP / JSON REST & RPC"]
        WS["Binary WebSocket (高频 PTY 字节流 & 状态推送)"]
        HookAPI["Local Hook Callback (接收 CLI Agent 状态事件)"]
    end

    subgraph Daemon["独立常驻 Rust 后端 (harbor-daemon)"]
        Axum["Axum + Tokio 运行时"]
        Core["harbor-core (Project探测 / RepoPool / WorkspaceFs / Presets)"]
        PtyMgr["PtyManager (POSIX PTY + 环形缓冲 + 三层状态机)"]
        SshEng["SshEngine (russh + russh-sftp + PortForward)"]
        Store["SQLite (rusqlite) + .harbor.toml"]

        Axum --> Core
        Axum --> PtyMgr
        Axum --> SshEng
        Axum --> Store
    end

    React <--> RPC
    React <--> WS
    RPC <--> Axum
    WS <--> Axum
    HookAPI --> PtyMgr
```

### 技术栈选型
- **后端**：Rust（Edition 2024）、`tokio`、`axum`、`rusqlite`、`portable-pty`、`russh` + `russh-sftp`、`grep-searcher`、`notify`、`ts-rs`。
- **前端**：React 19 + TypeScript + Vite + Vanilla CSS 设计系统 + Tauri v2；终端采用 `xterm.js`（WebGL 优先 + Canvas 回退，后续评估 `libghostty-vt` WASM）；预览采用 `CodeMirror 6` / `Monaco` + `@pierre/diffs`。

---

## 5. 分阶段实施路线图

- **Phase 0（当前 — 工程底座）**：Monorepo 脚手架、`harbor-protocol` + `ts-rs` 类型流水线、`harbor-core` 零约束单/多仓探测 + `WorkspaceFs`、`harbor-daemon` HTTP/WS + SQLite 基础、`harbor-cli`、`apps/web` 四段式 UI 骨架与实时联调、`apps/desktop` Tauri v2 薄壳。
- **Phase 1（V0.1 — 本地可自举 MVP）**：POSIX PTY 保活与 Binary WS 实时 TUI 终端分屏、多仓 Git Status/Diff 引擎、代码高亮预览与多仓 Diff 查看。
- **Phase 2（V0.2 — 零侵入 Remote & Bare Repo Pool & 三层状态机）**：`russh` + `russh-sftp` 远端文件树/日志/SSH 终端/端口转发、Bare Repo Pool 一键挂载/卸载 worktree、Claude Code / Codex / Agy CLI Hook + OSC 状态感知与系统通知。
- **Phase 3（V0.3 — IDE 级审阅闭环）**：Diff 行级批注一键 Bracketed Paste 注入 TUI、文件/日志拖拽引用、`ripgrep` 跨仓秒搜、Markdown/图片/Web 预览、`.harbor.toml` 快捷命令、`harbor` CLI 完善。
- **Phase 4（远期扩展）**：可选 Remote Daemon 模式（复用 `harbor-daemon` 二进制）、ACP 协议支持、插件/主题扩展。
