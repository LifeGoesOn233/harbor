# Changelog

All notable changes to Harbor are documented in this file.

## [0.2.1] - 2026-12-08

- Maximize the active terminal or preview tab across nested splits; restore the original pane ratios on exit.
- Distinguish process exit, requests for input or approval, and completed turns across local sessions and Remote Nodes. Clients track unread results independently.
- Improve terminal input and link handling, review delivery, Git diff readability, and file previews (Mermaid, static HTML galleries and standalone video).
- Add project icons and workbench fonts; align context menus across projects, sessions, files and terminals.
- The native archive includes the CLI, daemon, web bundle and desktop entry point. With Electron installed, launch `electron apps/desktop/electron/main.mjs` from the extracted directory.

## [0.2.0] - 2026-12-04

**Phase 1 & Phase 1.5 Milestone (`v0.2.0` · Protocol v3)** — converges Harbor onto the 2-level `Project → Session` + `Hub / Node` architecture, upgrades the IDE/Git/terminal workbench for daily high-intensity workflows, and delivers unified per-project multi-tab / multi-split panes.

### Highlights

- **Unified Per-Project Workbench (`WorkbenchStage`) & VS Code Preview Tabs**:
  - Merged terminal sessions and file/Diff previews into a uniform split-tree workbench (`harbor.workbenchLayouts.v3`) per project with horizontal & vertical 4-way drag-and-drop splits (`.wb-drop-catch-layer` above Portaled terminals), `Split Right` / `Split Down` actions, and Portal terminal pooling (moving/splitting/closing tabs never unmounts running xterm instances or stops backend sessions).
  - VS Code-style **single-click preview / double-click pinned (`isPreview`)** tabs for both files/Diffs and sessions, plus auto-pinning on terminal key input, edits, annotations, `To TUI`, `Ctrl+P`, or drag-and-drop.
  - Eliminated the redundant secondary Preview toolbar row by lifting `Preview | Source`, `Tree | Source`, `Unstaged | Staged`, `Unified | Split`, `Edit`, `Annotate`, `To TUI`, and `Copy` directly into `.wb-pane-header` (with container-query compacting for narrow split panes).
- **Zed / VS Code CodeMirror 6 Diff, Editor & Review Loop (`PreviewStage`)**:
  - Added `GET /api/sessions/{id}/git/structured-diff` and `/git/file-changes` (Local + Remote Node); replaced raw `diff --git` text dumps with `@codemirror/merge` per-file collapsible diffs (`Unified | Split` & unchanged folding) and added Git gutter markers (`added` / `modified` / `deleted`) in both Source view and `CodeMirrorEditor` (`POST /api/sessions/{id}/fs/write`).
  - Added multi-tab preview state persistence (`harbor.sessionPreviews.v1`), Markdown GFM + lightbox/local `/fs/raw` image rendering, `JsonTreeView`, `SVG Preview | Source`, inline line/Diff annotations with `Send Review (N) to TUI`, and deduplicated `Ctrl/Cmd+Click` file links.
- **Quick Open, Workspace Search, Git Operations & Right Explorer Decluttering**:
  - Cross-repo `Ctrl/Cmd+P` Quick Open (`GET /api/sessions/{id}/fs/files`) and `Ctrl/Cmd+Shift+P` full-text search (`GET /api/sessions/{id}/fs/search`, `rg`-accelerated with Rust fallback).
  - Full multi-repo Git workflow: two-line repo header, Stage / Unstage / Discard / Commit, branch switch & create, commit history Diff inspection, and Fetch / Pull / Push sync.
  - Replaced the standalone `Run` tab with `TodoPanel` (`TODO.md` discovery, inline `[ ]`/`[x]` toggles, line jump, `To TUI`), moving `.harbor.toml` commands, SSH port forwards, and `tail -f` into footer `StatusRunPopover`.
- **Sidebar State Views, Project/Session Archive & Terminal Polish**:
  - Clickable fold-only project cards, `Projects | States | Archived` tabs, project & session archiving (`Project.archived` + `PATCH /api/projects/{id}` & `/api/sessions/{id}`), project Pin/Rename/Reorder, and remote `OSC 0/2` session auto-rename on `RemoteNodePty` / `RemoteSshShell`.
  - Per-session isolated Find in Terminal, 10 terminal themes + custom colors, `Ligatures (DOM)` toggle, cursor & spacing settings, clipboard image paste (`/fs/paste-image`), session `.log` export, and Vite `manualChunks` (`xterm`, `codemirror`, `markdown`) + Rollup `@xterm/xterm@6.0.0` `requestMode` fix.
- **Electron Desktop, SSH Target Picker & Docker Dev-Remote Harness**:
  - Frameless integrated titlebar, native directory picker, `Cmd/Ctrl + =/-/0` zoom, Linux desktop entry installer (`scripts/install-desktop-linux.sh`), SSH command parser (`SshTargetPicker`), `docker/dev-remote/` persistent test environment, and expanded Playwright E2E + UI snapshot suites.

## [0.1.0] - 2026-12-02

Initial **MVP (`v0.1.0`)** release of Harbor — Agent-First ADE (Agent Development Environment) for Linux and macOS.

### Highlights

- **Decoupled Rust Daemon (`harbor-daemon`) + `harbor` CLI**:
  - Owns POSIX PTYs (`portable-pty`) with 2 MiB scrollback replay, 4 ms / 64 KiB output coalescing, and clean SIGTERM/SIGINT session & tunnel teardown.
  - Persistent SQLite project registry supporting zero-constraint directory auto-discovery (plain folder, single Git repo, multi-repo folder, bare-repo worktrees via `.git` + `commondir`).
  - Type-safe Rust ↔ TypeScript contract generated via `ts-rs` (`crates/harbor-protocol` → `apps/web/src/generated/`).
- **Four-Pane Agent Workbench (`@harbor/web` + Thin Electron Shell `@harbor/desktop`)**:
  - Keep-Alive terminal pool with WebGL LRU context leasing (max 6 concurrent WebGL contexts, automatic DOM fallback) and side-by-side split view.
  - Syntax-highlighted file preview (`highlight.js`) with UTF-8 char-boundary-safe 512 KiB truncation, line/range selection (`@file#L10-L25`), and **Bracketed Paste** (`To TUI`).
  - Concurrent multi-repo Git status (`porcelain=v2`) & unified diff viewer with Unstaged/Staged toggling and synthesized diffs for untracked files.
- **Zero-Invasion Remote Workspaces (SSH + SFTP + Port Forwards)**:
  - OpenSSH host discovery (`~/.ssh/config` or `$HARBOR_SSH_CONFIG`), SFTP file browsing (`russh-sftp` over `ssh -T -s sftp` + `ControlMaster`), remote SSH PTYs, `.harbor.toml` remote commands, and lifecycle-managed `ssh -N -L` port forwards.
- **Three-Layer Agent State Machine & Native Notifications**:
  - L1 `harbor hook <working|waiting_approval|idle|done>` CLI endpoint + `$HARBOR_SESSION_ID` / `$HARBOR_HOOK_URL` env injection.
  - L2 streaming `vte` bypass parser for `OSC 7501`, `OSC 9`, and `OSC 777;notify`.
  - L3 3s output idle watchdog + exit code state tracking, surfaced as sidebar/tab status lights and native Electron click-to-focus desktop notifications.
- **Playwright + Docker Fake SSH E2E & Visual Snapshot Suite**:
  - Cross-stack automated E2E suites for Web workbench, Docker Fake SSH (`SFTP` / `SSH PTY` / port forwards), real Electron shell, plus `pnpm capture:ui` visual gallery rendering.

### Deferred to Next Phase

- Bare Repo Pool management UI & API (`clone --bare`, `fetch --all --prune`, `worktree add/remove`).
- Visual UI redesign & frontend optimization pass (CodeMirror 6 / `@pierre/diffs` diff annotations, bundle code-splitting, virtualized preview).
