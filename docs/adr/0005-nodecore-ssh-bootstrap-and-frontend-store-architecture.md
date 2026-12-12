# ADR 0005: NodeCore, SSH Auto-Bootstrapped Node & Frontend Store Architecture

- **Status**: Accepted (extends [ADR 0001](0001-daemon-ui-decoupling.md) – [ADR 0004](0004-daemon-frontend-responsibilities.md))
- **Date**: 2026-12-10

## Context

After shipping `v0.2.0` / `v0.2.1` desktop & file workflow features, full-project evaluation (Phase 2 Pre-Refactor Waves 0–5) identified five structural bottlenecks that blocked reliable remote execution, Hub/Node scalability, and Phase 2 orchestration:

1. **Fragile SFTP / Remote-Shell Coupling**: Relying on SFTP + ad-hoc remote shell spawning (`RemoteSshShell`) meant SSH sessions lacked native file watching, `rg` search, CodeMirror structured diffs, L1/L2 hooks, or Hub-restart PTY survival, while SSH/local/node paths duplicated filesystem and Git logic.
2. **Protocol & Lifecycle Ambiguity**: `protocol_version: 3` left `facts` optional, derived session capabilities inconsistently across client and server, lacked explicit Hub/Node/Web handshake readiness ordering (`Hello` / `PtySync` / `ResyncRequired`), and coupled SSH port forwarding strictly to `NodeRef::Ssh` (preventing an HTTP/Remote Node from using a separate SSH tunnel host).
3. **Daemon Concurrency & Filesystem Boundaries**: Shared synchronous SQLite mutexes serialized async request tasks, schema upgrades diverged from fresh databases on foreign-key constraints, and filesystem writes/listings checked paths before opening rather than anchoring operations to root directory descriptors (`SafePath` / `openat`).
4. **Monolithic Frontend & Unbounded Initial Bundle**: `App.tsx` and 1,000+ line components (`WorkbenchStage`, `TerminalPane`, `PreviewStage`, `RightSidebar`, `LeftSidebar`) mixed cross-Hub async fetches, UI layout state, and heavy preview dependencies (`highlight.js`, `CodeMirror 6`, `marked`), causing ~2.57 MB of initial JS preloads and cross-Hub / cross-document race bugs.
5. **Shared-State E2E & Missing Static Node Release Artifact**: A monolithic `workbench.spec.ts` masked state pollution and intermittent failures, CI only ran `--project=web`, and releases lacked static Linux `musl` `harbor-node` binaries required by heterogeneous remote hosts.

## Decision

Adopt the unified **Hub / `NodeCore` / Zustand Store** architecture implemented across Waves 0–5:

1. **Protocol v4 (`crates/harbor-protocol/src/lib.rs`, `PROTOCOL_VERSION = 4`)**:
   - Make `facts: SessionFacts` (with owner-generated `generation`, monotonic `seq`, `process`, `turn`, `source`, `last_turn_outcome`) and `capabilities: SessionCapabilities` mandatory on `SessionSummary`.
   - Retire `GET /api/fonts` in favor of frontend local font enumeration & settings (completing [ADR 0004](0004-daemon-frontend-responsibilities.md)).
   - Decouple `forward_ssh_host` as an explicit optional association on locations and sessions so both `NodeRef::Ssh` and SSH-backed `NodeRef::RemoteDaemon` support managed `ssh -N -L` port forwards (`capabilities.forwards`).
   - Add `GET /api/sessions/{id}/tail`, `TurnTransition` event emission on PTY/hook state changes, `WsServerEvent::{PtySync, ResyncRequired, PtyInputError}`, and enforce ordered WS readiness (`subscribe` → `Hello` → client `PROTOCOL_VERSION` validation → ready → initial snapshot).

2. **Unified `NodeCore`, Transport Decoupling & SSH Auto-Bootstrapped `harbor-daemon --mode node`**:
   - Extract `NodeCore` (`crates/harbor-daemon/src/node_core.rs`) and `SafePath` / `openat` root-fd confinement (`crates/harbor-core/src/path.rs`, `crates/harbor-core/src/fs.rs`) as the single execution & safe workspace boundary shared by local Hub execution and headless `/node/*` workers.
   - Isolate HTTP Origin/CORS enforcement (`crates/harbor-daemon/src/transport/origin.rs`) and WebSocket stream/control multiplexing behind `WsRuntime` (`crates/harbor-daemon/src/transport/ws.rs`) so Hub and `--mode node` share transport framing without circular module coupling.
   - Replace SFTP + `RemoteSshShell` with automatic OpenSSH bootstrapping (`crates/harbor-daemon/src/hub/ssh_bootstrap.rs`): probe remote OS/arch, upload/cache versioned `harbor-daemon-<ver>` (preferring static `harbor-daemon-linux-<arch>-musl` builds published via `scripts/package-node-musl.sh`), deliver a `0600` Bearer token via stdin (never CLI argv), coordinate startup under an atomic remote `$DATA_DIR.lock`, manage detached node lifetime (`--idle-shutdown-secs`, `--orphan-timeout-secs`, `POST /node/shutdown`), and maintain self-healing `ssh -N -L` control tunnels with cursor-based WS log continuity (`from_offset`).
   - Support per-endpoint Bearer tokens (`--auth-tokens` / `HARBOR_NODE_AUTH_TOKENS`) alongside persistent vs ephemeral token-file lifecycles.

3. **Dedicated SQLite Worker (`crates/harbor-daemon/src/store/mod.rs`, `crates/harbor-daemon/src/store/migrations.rs`)**:
   - Isolate SQLite behind a dedicated single-owner worker thread with `WAL`, `busy_timeout`, and `foreign_keys = ON`.
   - Rebuild upgraded v2 tables inside a transaction so existing user databases receive identical foreign-key constraints as fresh installs while preserving persisted projects, locations, and sessions.

4. **Frontend Store & Lazy Component Architecture (`apps/web/src/`)**:
   - Organize client state into six focused Zustand stores: `hubStore`, `workbenchStore`, `previewStore` (with bounded clean-content LRU eviction), `draftStore`, `overlayStore`, and `appearanceStore`.
   - Enforce a single async identity contract: connections bind to Hub profile (with real `AbortController` cancellation on Hub switches), UI/REST mutations bind to monotonic `workspaceEpoch` + document/modal sequence guards, and terminal inputs/offline replays bind to PTY `generation`.
   - Wire global non-project surfaces (`activeSurface`) into workbench context derivation so global tabs (e.g. `surf:inbox`) can open and preserve layout without an active project.
   - Decompose monolithic components (`App.tsx` < 200 lines; `PreviewStage`, `WorkbenchStage`, `TerminalPane`, `RightSidebar`, `LeftSidebar`) into focused modules & hooks (`useTerminalLifecycle`, `useTerminalLinks`, `useTerminalSearch`, `useTerminalSizing`), unify menus onto `ViewportContextMenu`, remove legacy raw-DOM diff tables, adopt `highlight.js/lib/core` + `createRetryableLazy` & local `ChunkErrorBoundary` recovery for `PreviewStage`, modals, and individual heavy viewers (`CodeMirrorDocumentView`, `CodeMirrorDiffView`, `MarkdownPreviewBody`, `JsonTreeView`, `CsvTableView`, `HtmlPreviewFrame`) plus dynamic `import()` for `@xterm/addon-webgl` (keeping initial `dist/index.html` uncompressed JS `< 1.1 MB` and forbidding `markdown`, `codemirror`, `PreviewStage`, and `addon-webgl` preloads via `scripts/check-web-bundle.mjs`), and layer CSS via `@layer tokens, base, layout, components, overrides;` while leaving third-party `.xterm*` and `.cm-*` overrides unlayered.

5. **Isolated E2E Baseline, CI & Static `musl` Release Pipeline**:
   - Replace the shared-state `workbench.spec.ts` monolith with per-test isolated `*-workbench.spec.ts` specs using `tests/e2e/helpers/workbenchFixture.ts`.
   - Run Rust unit/clippy checks, `export-ts` drift guard, `scripts/check-versions.mjs`, Vitest, Electron desktop tests, `scripts/check-web-bundle.mjs`, and all five Playwright baseline suites (`web`, `ime-right-edge`, `electron`, `node`, `remote`) in `.github/workflows/ci.yml`.
   - Add the `build-node-musl` job (`x86_64-unknown-linux-musl`) in `.github/workflows/release.yml` using `scripts/package-node-musl.sh`.

## Consequences

### Positive
- Local, SSH, and direct Remote Node sessions share identical `NodeCore` semantics, full-text search, file writing, structured Git diffs, L1/L2 agent hooks, and Hub-restart PTY recovery.
- Eliminating `highlight.js` full bundle and `PreviewStage`/`CodeMirror`/modal eager imports cuts initial `dist/index.html` JS preloads from `2.57 MB` to `< 0.95 MB`.
- Async race conditions across Hub switches, TODO switches, modal closes, and PTY restarts are structurally guarded by `workspaceEpoch` and `generation`.
- Every E2E workbench test starts against a fresh daemon, Vite server, and temporary project fixture with zero cross-test state contamination.

### Trade-offs
- Breaking pre-v4 wire compatibility means Hub, CLI, Web bundle, and remote `harbor-node` binaries must share `PROTOCOL_VERSION = 4` (while existing SQLite `state.db` user data migrates automatically).
- Remote SSH hosts without network access from the Hub must either match a locally built binary, allow auto-upload of `harbor-daemon-linux-<arch>-musl` placed under `~/.local/share/harbor/node-bins/v<ver>/`, or run a compatible `harbor-daemon --mode node` directly.
