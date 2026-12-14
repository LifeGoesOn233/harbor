# Gate 4 终端冷重连快照、WebSocket 压缩流控、Resize 协调与 macOS 链接设计方案

> **文档状态**：已实施并完成本地全量门禁验证（[ADR 0006](adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md) · 待双端发布/真机 IME 复核） · **日期**：2026-12-13 · **目标分支**：`refactor/phase2-architecture`（基于 `5b201f1`，Gate 4 实机验收阻断收口，进入 Phase 2 之前完成）  
> **设计原则**：**不做最小实现、不做向后兼容**（已干净升级至 `PROTOCOL_VERSION = 5`，同步刷新 `ts-rs` 导出类型），端到端一次到位。  
> **对应清单**：[TODO.md · Gate 4 实机验收阻断修复](../TODO.md#L81-L88) · [ADR 0005](adr/0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md) · [ADR 0006](adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md) · [protocol.md](protocol.md)
> **实测验证基线**：Rust `190` 项单测、Clippy `-D warnings`、`x86_64-unknown-linux-musl` 静态 `harbor-daemon`（`16 MB`，statically linked, stripped）、Vitest `25 文件 / 95 项`、桌面单测 `15 项`、首屏 JS `935.52 kB / 1100 kB`、5 套 Playwright 基线共 `76 项` 全绿（模拟 `45 KB/s + 200ms RTT` 弱网冷重连 `887ms` 完成、下行仅 `1,815 wire bytes`、同尺寸冷重连与拖动期中间帧均 `0` 次多余 `SIGWINCH`）。

---

## 0. 已定稿核心决策摘要

| 主题 | 选定方案 | 关键取舍与边界 |
| :--- | :--- | :--- |
| **1. 服务端影子 VT 引擎** | **`libghostty-vt` (1.0 ABI)** + 正式引入固定版本 **Zig** | VT 语义最准，自带 `GhosttyFormatter`（`FORMAT_VT` / `FORMAT_PLAIN`）；以薄 `TerminalEmulator` trait + 专属单线程 Actor 隔离 `!Send + !Sync` FFI；CI/Release 全平台（含静态 `x86_64-unknown-linux-musl`）配齐 Zig |
| **2. WS 压缩与流控** | **`yawc 0.5+`（RFC 7692 `permessage-deflate`）** + 显式写缓冲上限 + 信用窗口流控 | 同时覆盖 前端↔Hub 与 Hub↔远端 Node，前端零新增 JS 包体；若 Phase 0 发现 Chromium window-bits 或 `musl` 阻断，按预案切回 `axum::extract::ws` + `flate2(zlib-rs)` 压缩帧 + 原生 `DecompressionStream("deflate-raw")` |
| **3. 滚屏历史策略（2A）** | **冷重连直发最多 `1,000` 行压缩 VT 快照 + 右键 `Open Full History`** | 防止长会话冷重连 xterm 主线程解析卡顿；在线期间 `@xterm/xterm` 仍保持 `scrollback: 10000`，服务端 `libghostty-vt` 设 `10 MiB` 上限保留完整历史，通过 `Open Full History` 在只读 CodeMirror 预览 Tab 检索，避免在终端内做 top-scroll `reset()` 拼接引发闪屏与丢选区 |
| **4. Resize 与黑屏加固** | **拖动期冻结前端 `term.resize()` 与后端 `SIGWINCH`，松手 `0ms` 同拍提交** | 删掉 `60ms + 100ms` 双定时器串联重置；OS 窗口缩放对 `cols` 与 `rows` 统一 ~150ms 尾沿防抖；冷附着/切 Tab 尺寸未变绝不发 `SIGWINCH`；防御 `?2026h` 冻结与 WebGL 切 Tab 空白 |
| **5. macOS Markdown 链接（A）** | **保持 macOS 原生单击 / `Cmd+Click` 跳转，`Ctrl+Click` 保留给右键菜单** | 补齐已解析链接悬停提示与远端 Hub 越界绝对路径的显式 toast 提示，避免静默无响应 |

---

## 1. 实机录屏与线上取证（问题画像）

基于 2026-12-12/13 Mac（`100.99.220.76` `/Applications/Harbor.app`）经 Tailscale `hkg` 中继（实测吞吐 **~30–80 KB/s**）直连 Linux Hub（`100.115.16.112:14747`）的 2 分 10 秒实机录屏与线上 PTY 字节抓取，确认全部现象由四重因素叠加造成：

1. **退出重开终端从头输出到尾（P0，录屏 `00:04–00:20`）**：
   - 现有 `from_offset` 增量游标仅存于前端内存 [hubWs.ts](../apps/web/src/api/hubWs.ts#L87)，退出重开或刷新页面时 `from_offset = None`。
   - 后端 [pty.rs](../crates/harbor-daemon/src/pty.rs#L103-L215) 没有虚拟终端状态机，仅维护 **2 MiB 原始 ANSI 字节环形缓冲**，冷重连时拆成 64 KiB 二进制帧（[ws.rs](../crates/harbor-daemon/src/transport/ws.rs#L349-L371)）无压缩全量灌给前端。
   - 实抓线上 `agy` 会话**工作在主屏（无 `?1049h`）**，高频使用 `\x1b[?2026h/l`（`1147` 次）与 `\x1b[nA`（`1045` 次）原地刷流式动画，且每次收到 `SIGWINCH` 都会清屏（`\x1b[2J\x1b[3J\x1b[H`）并重打整份对话历史；后端原始字节环不理解 `\x1b[3J`，将多份重复历史和动画全堆到 **2.17–3.95 MB**（触发 `truncated = true` 截断），导致低速链路重开像“放电影”一样慢放 16 秒。
2. **切 `agy` 标签黑屏 10 秒但悬停链接有效（P0，录屏 `00:31–00:43`）**：
   - `00:38` 黑屏状态下鼠标悬停仍能弹出 `Cmd+Click to open TODO.md`，证明 `term.buffer.active` 已写入数据而画布渲染被阻塞或丢失。
   - 成因叠加：切 Tab 宽度变化触发 `agy` 清屏重吐大块 `\x1b[?2026h ... 数百 KB ... ?2026l`，在慢速未压缩链路上反复触发 `@xterm/xterm 6.0.0` Mode 2026 延迟绘制（`1s` 安全超时与连续重装）/ `WriteBuffer` 主线程饥饿，并叠加 WebGL 上下文/图集切换或 `RenderService._isPaused` 同步竞争。
3. **Resize 拖动屏闪、松手延迟与 `agy` 多次重打（P1，录屏 `00:22–00:29`、`01:06–02:05`）**：
   - [useTerminalSizing.ts](../apps/web/src/hooks/useTerminalSizing.ts#L40-L135) 在拖动期每帧 rAF 立即 `term.resize()`，但后端 `SIGWINCH` 被 `ResizeObserver` 的 `60ms` 定时器与 `fitAndResize` 的 `100ms` `ptyResizeTimerRef` **串联重置成 `~160ms+`** 延迟，造成 `claude`/`codex`（alt-screen `?1049h`，33–128 KB）拖动屏闪与松手顿挫。
   - 而在主屏 `agy` 上，前端提前 reflow 破坏 `\x1b[nA` 行计数，随后迟到的 `SIGWINCH`（以及跨 Tab 切回时的尺寸差异）又触发 `agy` 清屏重打 400 KB 全量对话，在未压缩中继上耗时 12–21 秒。
4. **macOS 上 `Ctrl+Click` Markdown 超链接不跳转（P1，录屏 `00:56–00:58`）**：
   - [MarkdownPreviewBody.tsx](../apps/web/src/components/preview/MarkdownPreviewBody.tsx#L100-L167) 通过 `onClick` 跳转（左键单击 / `Cmd+Click`）并拦截 `onContextMenu`；macOS 将 `Ctrl+Click` 映射为右键事件（仅触发 `contextmenu`，不触发 `click`），故点击 `ADR 0005` 直接弹出右键菜单。同时发现远端 Hub 下指向工作区外绝对路径的链接会因 `desktopOwnsPaths` 为 `false` 而静默无提示。

---

## 2. 行业调研共识与选型依据

横向调研 `VS Code ptyHost`、`Paradev (Superset)`、Google `shpool`、Ghostty `libghostty-vt` / `zmx`、`tmux` / `Zellij`、`WezTerm mux`、`Mosh` 与 `ttyd` 后，确认行业对 **`@xterm/xterm` 宿主架构** 的最优解高度一致：

- **双路径架构（Live Pass-Through + Shadow Server VT + Atomic Snapshot）**：
  - 在线流式期继续直通原始 PTY 字节，零转义损耗，完整保留 OSC 8、OSC 52、OSC 133、Synchronized Output `?2026` 等能力；
  - 服务端同步维护一份影子 VT 状态机，将数 MB 的动画覆写、`SIGWINCH` 重绘与 `\x1b[3J` 消化为紧凑的终态屏幕与干净历史；冷重连只下发原子 VT 快照，同窗口 WS 闪断保留短期字节游标续传。
- **已明确否决的替代路线**：
  - `vt100` / `atuin-vt100`：**无水平 reflow**、丢 OSC 8、忽略 `\x1b[3J` 与 `?2026`、仅能格式化视口（正是 Google `shpool` 被迫重写 `shpool-vterm` 的原因）；
  - `avt`：`dump()` 不含滚屏历史，缺 OSC 8 / `3J` / `?2026`；
  - `wezterm-term`：未上 crates.io、依赖庞大（`zstd-sys`/图像/BiDi，静态产物膨胀 +10–25 MB）且仍无现成 ANSI 快照导出；
  - 原始字节环裁剪：对使用 `\x1b[nA` 原地覆写的 Ink / `agy` 根本无效，列宽变化后回放必错位；
  - `@xterm/xterm` 滚到顶自动分页拼接：无 `prependScrollback()` API，硬 `reset()` 会闪屏、丢选区、与实时流竞态且导致 `Cmd+F` 搜不到未加载历史。

---

## 3. 目标架构与详细设计

```mermaid
flowchart LR
    PTY["PTY Child (Local / Remote Node)"] -->|"8 KiB read"| Reader["pty-reader Thread"]
    Reader -->|"1. feed raw bytes"| VT["Shadow libghostty-vt Actor\n(Single-Thread Owner, 10 MiB SB)"]
    Reader -->|"2. seq + delta"| Ring["Bounded Raw Ring (512 KiB)\n(Warm WS Blip Catch-up)"]
    VT -->|"Cold Attach: FORMAT_VT <= 10k lines\nTail/History: FORMAT_PLAIN"| WS["yawc (permessage-deflate)\nHub <-> Node & Hub <-> Client"]
    Ring -->|"Live / from_offset Delta"| WS
    WS -->|"Credit-Based Ack + Coalesced rAF"| Xterm["@xterm/xterm 6.x\n(scrollback: 10000)"]
```

### 3.1 服务端影子 VT（`libghostty-vt` + Actor 封装 + Zig/musl 工具链）

1. **模块抽象与线程安全隔离**：
   - 新增 `crates/harbor-daemon/src/vt/`：
     - `mod.rs`：定义内部 `TerminalEmulator` trait（`feed`, `resize`, `snapshot_vt`, `export_plain`, `meta`）与结构化 `VtSnapshot { payload: Bytes, cols: u16, rows: u16, in_alt_screen: bool, in_sync_update: bool, total_lines: usize, truncated_history: bool }`。
     - `ghostty.rs`：封装 `libghostty-vt` C API（`libghostty-vt-sys` / safe crate）。鉴于底层句柄为 `!Send + !Sync`，每个活跃 `ManagedSession` 的 VT 状态完全驻留在专属单线程（可复用或紧耦合 `pty-reader` 线程 / 轻量通道 actor，避免跨线程锁与未定义行为）。
2. **状态维护与格式化能力**：
   - 初始化 `GhosttyTerminalOptions` 时设置 `max_scrollback = 10 * 1024 * 1024`（10 MiB 干净终端页，可容纳 ~10,000–30,000+ 行干净历史）。
   - `PtyManager::resize` 同步调用 VT 引擎的 `resize(cols, rows)`，让后端网格与前端及 PTY 保持一致的水平 reflow 状态。
   - **冷重连快照**：通过 `GhosttyFormatter`（`GHOSTTY_FORMATTER_FORMAT_VT`，配置 `extra` 选项保留光标、SGR、OSC 8 链接、模式与主/备屏切换）导出最近 **最多 1,000 行**（含当前屏幕）；并在后端确认以下不变量：
     - 若处于 `?1049h` 备屏应用（`codex` / `claude` / `vim`），必须按「重置 → 主屏滚屏与主屏内容 → 进入 `?1049h` → 备屏内容 → 光标位置与样式（`DECSCUSR`）→ 显式输入模式尾标（`?1000/1002/1003`、`?1006h` SGR 鼠标、`?2004h`、`?1004h`、`?25h/l`）」顺序输出；
     - 追踪 `?2026`（`SyncUpdate`）状态，冷重连抓快照时若正处于 `?2026h` 帧内，短暂等待最多 ~50–80ms 至 `?2026l` 闭合再采样，并在快照末尾防御性追加 `\x1b[?2026l`。
   - **干净纯文本输出**：升级 [pty.rs](../crates/harbor-daemon/src/pty.rs#L309-L335) 的 `read_scrollback_tail` 及新增历史读取接口，优先调用 `GHOSTTY_FORMATTER_FORMAT_PLAIN` 导出完整/尾部干净文本，顺带解决 `harbor sessions tail` 与未来 Phase 2 Agent 读上下文被 `agy` 原地刷新污染的问题。
3. **三层附着语义（[pty.rs](../crates/harbor-daemon/src/pty.rs) `subscribe_from`）**：
   - **① 首次新会话附着**（`had_subscriber == false` 且初始启动输出尚小，例如 `<= 16 KiB`）：仍发原始字节以保留完整的初始能力探测（保障 `DECRPM 2026` / `DA1` 探测测试通过）。
   - **② 同窗口 WS 闪断重连**（`from_offset = Some(off)` 仍在 512 KiB 有界增量环内）：零 `reset` 直发原始增量字节，零闪屏、零丢失。
   - **③ 冷重连 / App 重开 / 游标淘汰**（`from_offset = None && had_subscriber == true`，或 `off` 已滑出增量环）：下发 `libghostty-vt` 原子快照并钉死对应 `snapshot_seq`，实时广播严格从 `seq > snapshot_seq` 续接。
   - **无人附着时的探测兜底**：当会话当前无活跃客户端附着时，daemon 在收到 `DA1` / `DSR 6n` / `DECRPM` / `OSC 10-11` 查询时返回确定性本地应答，防止后台启动的 TUI 卡在探测等待。
4. **远端 `--mode node` 对齐**：
   - 由于 `PtyManager` 位于 `NodeCore` 内，远端 Node 自动获得同等影子 VT 与快照能力；
   - Hub 侧 `PtyChannel`（[client.rs](../crates/harbor-daemon/src/hub/remote_node/client.rs#L64-L146)）不再在 Hub 内存冗余缓存 2 MiB 原始字节环，而是保留轻量的最近增量窗口 + 冷重连直接向远端 Node 请求一次已压缩的新鲜 VT 快照。
5. **Zig 与静态 `musl` 构建集成**：
   - 锁定 `libghostty-vt-sys` 上游 `build.zig.zon` 要求的精确 Zig 版本；
   - 在 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 与 [.github/workflows/release.yml](../.github/workflows/release.yml)（`verify`、`build` 的 `linux-x64` / `macos-arm64` 及 `build-node-musl`）接入 `setup-zig` + Zig cache，确保静态 `x86_64-unknown-linux-musl`（以及可选 `aarch64`）零网络外部依赖可控构建（支持 `GHOSTTY_SOURCE_DIR` / `GHOSTTY_ZIG_SYSTEM_DIR` 离线打包变量）。

### 3.2 协议 v5（`PROTOCOL_VERSION = 5`）与 `yawc` WS 压缩 / 流控

1. **协议干净升级至 v5（不向后兼容）**：
   - 更新 `PROTOCOL_VERSION = 5`（[lib.rs](../crates/harbor-protocol/src/lib.rs#L4)、[hubProfiles.ts](../apps/web/src/api/hubProfiles.ts#L4)、[daemonBootstrap.mjs](../apps/desktop/electron/daemonBootstrap.mjs#L5)），重跑 `cargo run -p harbor-protocol --bin export-ts` 刷新 `apps/web/src/generated/`。
   - 扩展 `WsServerEvent::PtySync`：增加 `cols: u16`、`rows: u16`、`is_snapshot: bool`、`truncated_history: bool`，使前端在写入快照前就能校准到服务端精确尺寸并获知历史是否被 10,000 行截断。
   - 新增流控信用回执 `WsClientEvent::PtyAck { session_id: String, bytes: u32 }`（或二进制帧 `0x04`）。
2. **WebSocket 传输切换到 `yawc 0.5+`（RFC 7692 `permessage-deflate`）**：
   - 替换 Hub/Node 服务端（[routes/ws.rs](../crates/harbor-daemon/src/routes/ws.rs)、[node/server.rs](../crates/harbor-daemon/src/node/server.rs)、[transport/ws.rs](../crates/harbor-daemon/src/transport/ws.rs)）的 `axum::extract::ws` 与 Hub→Node 客户端（[client.rs](../crates/harbor-daemon/src/hub/remote_node/client.rs)）的 `tokio-tungstenite` 为 `yawc 0.5+`（启用 `axum` 特性与 `zlib-rs`/纯 Rust deflate，配置 `CompressionLevel::fast()` 与 `context_takeover`，并调高 `max_payload_read` 至 `16 MiB` 以承载大快照）。
   - **Phase 0 显式兜底规则**：若 Phase 0 Spike 中发现 `yawc` 与 Electron 45 Chromium 的 window-bits 协商或静态 `musl` 构建存在无法绕开的兼容性问题，立即按已验证的备选路径切换：`axum::extract::ws` + `flate2(zlib-rs)` 应用层压缩二进制帧 + 前端原生 `DecompressionStream("deflate-raw")`。
3. **写缓冲上限、优先级调度与慢客户端快照追平**：
   - 显式限制单连接写缓冲（`write_buffer_size = 16 KiB`、`max_write_buffer_size = 512 KiB`）及有界发送队列，杜绝弱网 OOM / bufferbloat；
   - 出站帧分优先级：**Control / Input / Resize / Ack > 当前活跃聚焦会话 > 后台非聚焦会话**；
   - **按会话信用流控（VS Code 模型）**：`HighWatermark = 96 KiB`、`LowWatermark = 16 KiB`、`AckStep = 8 KiB`（由前端 `term.write(chunk, cb)` 回调驱动）；
   - **永不因慢客户端阻塞后台 PTY**：当某远端连接长期耗尽信用且落后超过阈值（如 `512 KiB`），不 pause 服务端 OS PTY fd，而是为该客户端丢弃中间原始字节块，待信用恢复后从影子 VT 重新下发一份压缩后的最新快照追平。

### 3.3 滚屏历史策略（方案 2A）与 `Open Full History`

1. 冷重连快照默认包含最多 **1,000 行**（兼顾弱网极速重连与 xterm 主线程解析 `< 50 ms`，在线保持 `scrollback: 10000`）；配合 `permessage-deflate` 后压缩仅约 15–25 KB，不再产生逐帧慢放或切回卡顿。
2. 后端保留完整干净历史（受 `10 MiB` 字节上限约束），并提供全量/分页纯文本历史接口（`GET /api/sessions/{id}/tail` 增强或 `GET /api/sessions/{id}/history`）。
3. 前端 [TerminalPane.tsx](../apps/web/src/components/TerminalPane.tsx) 右键菜单新增 **`Open Full History`**（位于 `Export Session Log (.log)` 附近），点击后以只读预览 Tab（CodeMirror 文档视图）打开完整历史记录，支持全文搜索、行号跳转与 `To TUI` 引用，完全不干扰原终端。

### 3.4 Resize 协调与 `@xterm/xterm` Mode 2026 / WebGL 加固

1. **消除串联重置与拖动期失步**：
   - 移除 [useTerminalSizing.ts](../apps/web/src/hooks/useTerminalSizing.ts#L118-L135) 中多余的 `60ms` `resizeTimer`（消除与 `100ms` `ptyResizeTimerRef` 叠加导致的 `160ms+` 延迟）。
   - 联动 [usePaneResize.ts](../apps/web/src/hooks/usePaneResize.ts) 与 [SplitTree.tsx](../apps/web/src/components/workbench/SplitTree.tsx)：通过轻量共享拖拽状态/通知，在内部侧栏与分屏条拖拽期间**同时冻结前端 `term.resize()` 与后端 `sendPtyResize()`**（彻底消除拖动屏闪，且避免中途多次触发主屏 `agy` 清屏重打），在 `mouseup` / `pointerup` 松手瞬间 **`0ms` 同步提交**；外部 OS 窗口缩放时对 **`cols` 与 `rows` 两者**统一做单阶段 ~150ms 尾沿防抖。
2. **冷附着 / 切 Tab 零多余 `SIGWINCH`**：
   - 先就绪字体与容器非零几何尺寸再发起 `subscribe_session`；
   - 收到 `PtySync` 快照时，若 `is_snapshot == true` 且快照自带 `(cols, rows)` 与当前容器拟合结果一致，**不发送任何 `SIGWINCH`**；若不一致，则先将 `xterm` `resize` 到快照的 `(cols, rows)`、屏蔽 `term.onData` 直至 `term.write(snapshot, cb)` 完成，再于回调后执行一次对齐到实时视口的 `term.resize()` + `sendPtyResize()`。
   - 后台隐藏 Tab 切回可见时，若尺寸与服务端一致，仅执行 `term.refresh(0, term.rows - 1)` 唤醒渲染器而不发 `SIGWINCH`。
3. **`@xterm/xterm 6.x` 黑屏与同步块防御**：
   - 检查并升级 `@xterm/xterm` 至最新 `6.x` 修复版（覆盖 `#5801` `?2026` 块内 `2J` 滚动条回跳与 `#6257`/`#6258` WebGL 上下文恢复空白修复，见 [apps/web/package.json](../apps/web/package.json)）；
   - 将短时间内涌入的高频 WS PTY 帧按 `~16ms` rAF 合并后再调 `term.write()`，防止大块重绘饿死帧绘制；
   - 在 [webglPool.ts](../apps/web/src/api/webglPool.ts) 切回可见 / 上下文恢复 / DPR 变化时调用 `clearTextureAtlas()` + `term.refresh()` 消除空白画布。

### 3.5 macOS Markdown 超链接交互（方案 A）

- 保持 [MarkdownPreviewBody.tsx](../apps/web/src/components/preview/MarkdownPreviewBody.tsx) 渲染态：**左键单击**与 **`Cmd+Click`** 直接打开工作区内文件/外链；**`Ctrl+Click`** 继续作为 macOS 原生右键弹出菜单。
- 为解析成功的工作区相对路径链接添加清晰的悬停提示 `title`（如 `Click to open <relPath>`）；在 Mac 连远端 Linux Hub 等 `desktopOwnsPaths === false` 场景下，点击工作区外绝对路径链接时通过可见 toast 提示原因（“Remote session cannot open external host path locally”），不再静默无反应。

---

## 4. 分阶段实施计划与关键文件清单

### Phase 0 · 工具链与核心库验证 Spike（前置门禁，通过后再大改主线）
- **目标**：在 `refactor/phase2-architecture` 开动正式重构前，用最小验证工程实测两个外部高风险点：
  1. 本机安装固定版本 Zig，验证 `libghostty-vt` 编译与 `x86_64-unknown-linux-musl` 静态交叉编译，实测 `GhosttyFormatter`（`FORMAT_VT` + `FORMAT_PLAIN`）对 scrollback、alt-screen、`?1006h` 鼠标、`?2026`、OSC 8、CJK 宽字符的覆盖度与缺失项（确定需要我们外包补多少模式尾标）。
  2. 实测 `yawc 0.5+` 与 `axum 0.8` 集成、Electron 45 / Playwright Chromium 的 RFC 7692 `permessage-deflate` 握手与上下文压缩率，以及 `musl` 静态链接（若不通过立即启用 `flate2(zlib-rs)` 兜底）。

### Phase 1 · 后端影子 VT、`NodeCore`、协议 v5 与 `yawc` 压缩流控
- 涉及文件：
  - [crates/harbor-protocol/src/lib.rs](../crates/harbor-protocol/src/lib.rs)（`PROTOCOL_VERSION = 5`、`PtySync`、`PtyAck`、History DTO + `export-ts`）
  - 新增 `crates/harbor-daemon/src/vt/{mod.rs, ghostty.rs}`
  - [crates/harbor-daemon/src/pty.rs](../crates/harbor-daemon/src/pty.rs)、[crates/harbor-daemon/src/node_core.rs](../crates/harbor-daemon/src/node_core.rs)、[crates/harbor-daemon/src/routes/sessions.rs](../crates/harbor-daemon/src/routes/sessions.rs)
  - [crates/harbor-daemon/src/transport/ws.rs](../crates/harbor-daemon/src/transport/ws.rs)、[crates/harbor-daemon/src/routes/ws.rs](../crates/harbor-daemon/src/routes/ws.rs)、[crates/harbor-daemon/src/node/server.rs](../crates/harbor-daemon/src/node/server.rs)、[crates/harbor-daemon/src/hub/remote_node/client.rs](../crates/harbor-daemon/src/hub/remote_node/client.rs)
  - [crates/harbor-cli/src/client.rs](../crates/harbor-cli/src/client.rs)

### Phase 2 · 前端水合、流控 Ack、Resize 协调、黑屏加固与 `Open Full History`
- 涉及文件：
  - [apps/web/package.json](../apps/web/package.json)（评估升级 `@xterm/xterm` 最新 `6.x`）
  - [apps/web/src/api/hubProfiles.ts](../apps/web/src/api/hubProfiles.ts)、[apps/desktop/electron/daemonBootstrap.mjs](../apps/desktop/electron/daemonBootstrap.mjs)、`apps/web/src/generated/`
  - [apps/web/src/api/hubWs.ts](../apps/web/src/api/hubWs.ts)、[apps/web/src/api/webglPool.ts](../apps/web/src/api/webglPool.ts)
  - [apps/web/src/hooks/useTerminalLifecycle.ts](../apps/web/src/hooks/useTerminalLifecycle.ts)、[apps/web/src/hooks/useTerminalSizing.ts](../apps/web/src/hooks/useTerminalSizing.ts)、[apps/web/src/hooks/usePaneResize.ts](../apps/web/src/hooks/usePaneResize.ts)、[apps/web/src/components/workbench/SplitTree.tsx](../apps/web/src/components/workbench/SplitTree.tsx)
  - [apps/web/src/components/TerminalPane.tsx](../apps/web/src/components/TerminalPane.tsx)、[apps/web/src/stores/previewStore.ts](../apps/web/src/stores/previewStore.ts)、[apps/web/src/components/PreviewStage.tsx](../apps/web/src/components/PreviewStage.tsx)

### Phase 3 · macOS Markdown 链接（方案 A）、CI/Release Zig 流水线与文档同步
- 涉及文件：
  - [apps/web/src/components/preview/MarkdownPreviewBody.tsx](../apps/web/src/components/preview/MarkdownPreviewBody.tsx)
  - [.github/workflows/ci.yml](../.github/workflows/ci.yml)、[.github/workflows/release.yml](../.github/workflows/release.yml)（引入 Zig + cache，覆盖 `linux-x64`、`macos-arm64`、`x86_64-unknown-linux-musl`）
  - 同步 [protocol.md](protocol.md)、[architecture.md](architecture.md)、[DESIGN.md](DESIGN.md)、[TODO.md](../TODO.md) 与新 ADR（记录协议 v5 + `libghostty-vt` + `yawc` 决策）。

### Phase 4 · 自动化门禁与模拟弱网 / 双端实机验收
- **新增 / 扩充自动化测试**：
  - Rust 单测与集成测试：shadow VT 对 `\x1b[nA` 原地动画折叠、`\x1b[3J` 清理、`?1049h` 主/备屏双层保留、`?2026h` 截断防御、`GhosttyFormatter` 输出等价性、慢客户端快照追平不卡死 PTY；
  - Playwright E2E：模拟多轮全量清屏重打后冷重连（验证传输字节与重放帧数大幅收敛，不从头慢放）；拖动侧栏/分屏条期间 0 次中间 resize + 松手立即同步；切 Tab 零多余 `SIGWINCH`；`yes` 洪水下 `Ctrl+C` 响应；Markdown 工作区与越界外链提示。
- **模拟弱网实机验证（`tc netem` 或限速代理模拟 `40–50 KB/s + 200 ms RTT`）**：
  - 模拟真实 `agy` 主屏对话场景，退出重开 `Harbor.app` **≤ 2.5s** 完成秒开呈现且无黑屏冻结；
  - 拖动分屏条/侧栏无屏闪、松手无 160ms 串联卡顿，且仅在尺寸实际变更时触发单次完整重排；
  - 完成 Linux 物理桌面 Fcitx 5 IME 复核与 GitHub Actions CI + `musl` 打包冒烟，双端重新同步验收后关闭 Gate 4。
