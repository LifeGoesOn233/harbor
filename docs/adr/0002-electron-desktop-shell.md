# ADR 0002: Converge Desktop Shell on Thin Electron (Superseding Tauri v2)

- **Status**: Accepted (partially supersedes [ADR 0001](0001-daemon-ui-decoupling.md))
- **Date**: 2026-12-02

## Context

In [ADR 0001](0001-daemon-ui-decoupling.md), we separated `harbor-daemon` (Rust) from the frontend UI and initially wrapped `apps/web` in a thin Tauri v2 shell.

During real-world dogfooding on Ubuntu 22.04 (X11 + NVIDIA RTX 4090) and reviewing peer ADE architectures (Orca, T3 Code, Paseo, Superset, VS Code), we observed that:

1. **Linux WebKitGTK is a structural bottleneck**: WebKitGTK 4.1 on Linux X11 + proprietary NVIDIA drivers exhibits severe DMA-BUF compositing stalls, high CPU overhead during interactive WebGL/xterm rendering, and distro-dependent GTK/WebKit2GTK build dependencies.
2. **Chromium provides consistent cross-platform GPU rendering**: Electron (Chromium + Skia + V8) eliminates Linux WebKitGTK quirks, handles CJK IMEs (`fcitx5`/`ibus`) and HiDPI scaling reliably, and removes native Linux GTK/WebKit development dependencies from CI and local onboarding.
3. **Daemon decoupling already prevents traditional Electron bloat**: Because PTYs, Git discovery, filesystem drivers, SQLite, and future SSH/SFTP remain inside the ~23 MiB Rust `harbor-daemon` (with zero native Node C++ addons such as `node-pty`), the Electron shell stays under ~150 lines of glue code (`apps/desktop/electron/`).

## Decision

Supersede the Tauri v2 shell with a **thin Electron (Chromium) desktop shell** in `apps/desktop/electron/`, while preserving the decoupled `harbor-daemon` + `apps/web` architecture defined in ADR 0001. Frameless window chrome, zoom IPC (`webFrame.setZoomFactor`), Linux 1x subpixel crispness, and WebGL/DOM fallback rules are further specified in [ADR 0003](0003-warm-obsidian-islands-ui-and-desktop-rendering.md).

## Consequences

- **Positive**: Identical Chromium GPU/WebGL2 rendering across Linux and macOS; zero native C++ Node addons; simpler CI and local setup without Linux `webkit2gtk`/`gtk3` system packages; full alignment with modern ADE frontend ecosystems (CodeMirror 6 / Monaco / `@xterm/xterm` / `ghostty-web`).
- **Trade-offs**: Larger desktop distribution footprint (~120 MB) and baseline renderer RAM compared to WebKitGTK, mitigated by keeping all heavy runtime state and multi-repo/PTY concurrency in `harbor-daemon`.
