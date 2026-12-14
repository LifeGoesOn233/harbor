# ADR 0006: Shadow VT Snapshot, Compressed WS Flow Control & Resize/Link Hardening

- **Status**: Accepted (extends [ADR 0001](0001-daemon-ui-decoupling.md) – [ADR 0005](0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md))
- **Date**: 2026-12-13

## Context

Real-device acceptance testing from macOS (`Harbor.app`) connected over a throttled Tailscale relay (`~30–80 KB/s`) to a Linux Hub uncovered four structural defects that prevented Gate 4 sign-off:

1. **Full Raw Replay on Cold Reattach (P0)**: While `from_offset` covered in-memory WebSocket drops, closing/reopening the app or page reset `from_offset = None` and replayed the entire 2 MiB raw ANSI ring uncompressed in 64 KiB chunks. Primary-screen TUI agents (`agy`) emitting high-frequency `\x1b[?2026h/l` sync blocks, `\x1b[nA` in-place cursor rewrites, and `\x1b[2J\x1b[3J\x1b[H` clear-scrollback redraws bloated raw buffers to multi-megabyte sizes that replayed slowly frame-by-frame.
2. **Tab-Switch Black Screen & Write Starvation (P0)**: Switching tabs triggered spurious `SIGWINCH` or uncoalesced hundreds-of-KB Mode `?2026` redraws alongside unrefreshed `@xterm/addon-webgl` texture atlases.
3. **Cascading Drag Resize Flicker & `~160ms+` Release Stall (P1)**: Dragging split/sidebar sashes triggered per-frame frontend `term.resize()` (reflowing primary-screen cursors) while backend `SendPtyResize` ran behind a cascaded `60ms + 100ms` timer pair.
4. **macOS `Ctrl+Click` Markdown Link Mismatch & Silent Remote Paths (P1)**: macOS maps `Ctrl+Click` to `contextmenu` rather than `click`, and clicking out-of-workspace absolute links against a remote Hub failed silently when `desktopOwnsPaths === false`.

## Decision

Upgrade cleanly to **Protocol v5 (`PROTOCOL_VERSION = 5`)** with no backwards compatibility for v4:

1. **Server-Side Shadow VT Engine (`ghostty-vt` / `libghostty-vt 1.0.1` + Zig `0.17.1`)**:
   - Introduce `crates/harbor-daemon/src/vt/` (`TerminalEmulator` trait + `VtActorHandle` single-thread OS actor isolating `!Send + !Sync` FFI, backed by `GhosttyVtEmulator`).
   - Maintain `10 MiB` clean scrollback (`DEFAULT_VT_MAX_SCROLLBACK_BYTES`), synchronize PTY dimensions via `resize_blocking`, cache clean primary-screen VT/plain state prior to `?1049h`/`?1047h`/`?47h`, disable unnecessary OSC 4 palette emission (`.with_palette(false)`), preserve `DECSCUSR` cursor styles, wait non-blockingly up to `60ms` for open `?2026h` synchronized output to close (appending defensive trailing `\x1b[?2026l` on timeout), and auto-reply to CSI capability queries while detached (deduplicating Tier-1 startup raw replay via `had_detached_reply`).
   - Use `Format::Vt` (capped at `1,000` rows for instant xterm.js cold hydration, while `@xterm/xterm` keeps `scrollback: 10000` live) for cold-attach `Snapshot` syncs, and `Format::Plain` for sanitized `/tail` and `/history` outputs.
   - Pin Zig `0.17.1` in `.github/workflows/{ci,release}.yml` (Linux native & static `x86_64-unknown-linux-musl`; macOS links the official sha256-verified prebuilt XCFramework).

2. **RFC 7692 `permessage-deflate` & Priority Credit Flow Control (`yawc 0.5`)**:
   - Replace `axum::extract::ws` and `tokio-tungstenite` with `yawc 0.5` (`zlib` + `rustls-ring`, `max_payload_read = 16 MiB`) on both Browser↔Hub (`/ws`) and Hub↔Node (`/node/ws`).
   - Enforce a 3-lane biased priority outbound scheduler (`Control / Focus / Ack > Focused Session PTY > Background PTY`) in `crates/harbor-daemon/src/transport/ws.rs` paired with explicit Hub/Node stream bounds (`512 KiB` `RawDeltaRing`) and `FocusSession` tracking.
   - Enforce per-session credit flow control (`96 KiB` high watermark, `16 KiB` low watermark, `8 KiB` frontend `PtyAck` cadence driven by `term.write(chunk, cb)`). When a slow client lags beyond `512 KiB` with exhausted credit, drop stale raw deltas without blocking the OS PTY fd and catch up via a fresh Shadow VT `Snapshot`.

3. **Option 2A Scrollback, Top Floating Banner & `Open Full History`**:
   - Cold reattach streams at most `1,000` VT-formatted lines inline by default (`MAX_INLINE_SNAPSHOT_ROWS = 10_000`); when `truncated_history === true` and the user scrolls to `viewportY === 0`, a non-intrusive floating pill surfaces at the top edge offering inline expansion (`Load +2,000` via `subscribe_session.max_rows` with scroll-line anchoring) and 1-click `Full History`. Full clean history (up to the `10 MiB` VT limit) is served via `GET /api/sessions/{id}/history` (`/node/sessions/{id}/history`) in a read-only CodeMirror preview tab.

4. **Resize Coordination & WebGL/Mode-2026 Hardening**:
   - Replace dual `60ms + 100ms` timers in `useTerminalSizing.ts` with `resizeDragState.ts` sash and Electron OS window (`will-resize` / `resized`) drag freeze (blocking both `term.resize()` and `sendPtyResize()` while dragging), `0ms` synchronous commit on release, and single `150ms` trailing OS window debounce.
   - Defer `sendPtyResize` until `PtySync` reports server `(cols, rows)` (`fitLocalOnly()` + `hasServerSizeRef`), yielding zero spurious `SIGWINCH` frames on same-geometry cold attach and tab switching.
   - Apply Shadow VT `resize_blocking` strictly before kernel `TIOCSWINSZ`, and absorb post-resize `\x1b[3J` or `>48 KiB` redraw storms at the PTY owner (`Watching` -> `Prebuffering` -> `Absorbing`, bounded `20–400ms`) into a single `1,000`-row `PtySync(Snapshot)` replacement (with credit reset), while small `?2026h...l` alt-screen repaints pass straight through.
   - Coalesce live writes per animation frame (`rAF`), skip redundant `clearTextureAtlas()` calls during routine resizes/snapshot swaps, and restrict full atlas clears to WebGL context setup/loss, DPR changes, and font/theme/zoom updates.

5. **Option A macOS Markdown Hyperlinks**:
   - Keep Left Click / `Cmd+Click` link navigation and preserve `Ctrl+Click` for macOS native context menus; add resolved path `title` tooltips and visible toast feedback when clicking remote/external host paths (`desktopOwnsPaths === false`).

## Consequences & Verified Metrics

- Cold reattach of `>350 KiB` raw `agy`-style redraws compresses to **~1.8 KiB** on the wire (`1,815` downstream bytes) and completes in **887 ms** (408 ms isolated) over a simulated `45 KB/s + 200ms RTT` WAN proxy (`<= 2.5s` target), with `0` redundant `SIGWINCH` frames.
- Verified after final edits: `190` Rust unit/integration tests, `25` Vitest files (`95` tests), `15` Desktop Node tests, static `x86_64-unknown-linux-musl` `harbor-daemon` binary (`16 MB`, statically linked, stripped), `935.52 kB / 1100 kB` initial web JS bundle, and all `5` Playwright E2E suites (`76` tests total).
- Hub, CLI, Desktop, Web, and remote `--mode node` workers must align on `PROTOCOL_VERSION = 5`.
