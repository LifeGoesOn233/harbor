# Harbor Daemon Protocol Specification

`harbor-daemon` exposes a local control plane (HTTP/JSON) and a real-time data plane (WebSocket) bound strictly to `127.0.0.1` by default (default port `4747`, configurable via `HARBOR_PORT` or `--port`), enforcing Origin/CORS guards against untrusted cross-origin requests.

All JSON DTOs are defined in `crates/harbor-protocol` and exported to `apps/web/src/generated/` via `ts-rs`.

## 1. Runtime Discovery

When `harbor-daemon` starts, it writes a runtime manifest to:
- Linux: `$XDG_DATA_HOME/harbor/daemon.json` (fallback `~/.local/share/harbor/daemon.json`)
- macOS: `~/Library/Application Support/harbor/daemon.json` (or `$HARBOR_DATA_DIR/daemon.json`)

```json
{
  "pid": 12345,
  "host": "127.0.0.1",
  "port": 4747,
  "version": "0.2.1",
  "protocol_version": 5,
  "mode": "hub",
  "started_at": "2026-12-01T00:00:00Z"
}
```

## 2. HTTP Control Plane (`/api/*` & `/node/*`)

A single `harbor-daemon` binary supports `--mode hub` (default) and `--mode node` (`HARBOR_MODE`):
- **Hub (`--mode hub`)**: Persists abstract `Project`, remembered `locations` (including optional `forward_ssh_host`), and durable `Session` metadata (bound to `<NodeRef, root_path>` + optional `forward_ssh_host`) in SQLite via a dedicated worker thread, owns local PTYs via `NodeCore`, auto-bootstraps remote SSH `harbor-daemon --mode node` workers over OpenSSH `ssh -N -L` control tunnels, connects to `remote_daemon` nodes via deduplicated HTTP + WebSocket clients, and merges live + `stopped` sessions under globally unique UUIDs.
- **Node (`--mode node`)**: Headless `NodeCore` worker exposing `/node/*` + `/api/health` (`mode: "node"`), protected by Bearer authentication (`--auth-token`, `--auth-token-file`, or explicit `--allow-unauthenticated` for trusted local tests), with optional `--idle-shutdown-secs` and `--orphan-timeout-secs` lifecycle guards. Owns remote PTYs in memory alongside a single-thread `libghostty-vt` Shadow VT Actor and `512 KiB` raw delta ring keyed by Hub-assigned `session_id` UUIDs so Hub restarts transparently re-sync live remote sessions via compressed Shadow VT snapshots or warm delta streams (`PtySync`).

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Daemon health, version, PID, uptime, `protocol_version: 5`, `mode` (`hub` \| `node`) |
| `GET` | `/api/runtime/status` | Live Hub runtime status including connected/offline Node state and active SSH hosts |
| `GET` | `/api/presets` | Built-in and configured TUI agent presets (`claude-code`, `codex`, `agy`, `shell`) |
| `GET` | `/api/ssh/hosts` | Concrete host aliases discovered from `~/.ssh/config` (including `identity_file`) |
| `POST` | `/api/ssh/hosts` | Append or upsert an SSH host alias entry (`SaveSshHostRequest`) into `~/.ssh/config` |
| `GET` | `/api/projects` | List logical Projects ordered by `pinned DESC, sort_order ASC, created_at DESC` |
| `POST` | `/api/projects` | Create an abstract Project (`name`) with optional initial `(node, root_path)` |
| `POST` | `/api/projects/reorder` | Persist drag-and-drop Project display order (`ReorderProjectsRequest`) |
| `PATCH` | `/api/projects/{id}` | Rename (`name`), pin/unpin (`pinned`), or archive/unarchive (`archived`) a Project (`UpdateProjectRequest`; archiving stops its sessions/forwards) |
| `DELETE` | `/api/projects/{id}` | Delete a Project, stop its sessions and clean up SSH forwards (never deletes files on disk) |
| `PUT` | `/api/projects/{id}/icon` | Set the custom icon (raw `image/png`, static PNG, ≤64 KiB, ≤128×128 pixels). Returns `200` with the updated `Project` and a new opaque `icon_revision`. |
| `GET` | `/api/projects/{id}/icon?rev={icon_revision}` | Fetch `image/png` (`404` if unset); the optional revision enables private browser caching. Project lists contain only the revision, never image bytes. |
| `DELETE` | `/api/projects/{id}/icon` | Restore the default icon. Returns `200` with the updated `Project` and `icon_revision: null` (also `null` when unset). |
| `GET` | `/api/sessions?project_id=...` | List merged live (`local` + `remote_daemon`) and persisted `stopped` / `archived` sessions |
| `POST` | `/api/sessions` | Spawn & persist a Session bound directly to `<node, root_path>` (Local, SSH, or Harbor Node) |
| `PATCH` | `/api/sessions/{id}` | Rename (`title`) or archive/unarchive (`archived`) a persisted/live Session (`UpdateSessionRequest`; archiving stops live PTY) |
| `POST` | `/api/sessions/{id}/stop` | Stop the underlying PTY process while keeping the persisted Session (`stopped`) browsable |
| `POST` | `/api/sessions/{id}/restart` | Respawn a stopped/exited Session with its original `id`, `<node, root_path>`, and optional `resume: true` |
| `DELETE` | `/api/sessions/{id}` | Terminate PTY if live and permanently delete the Session record |
| `POST` | `/api/sessions/{id}/paste` | Inject text into a PTY via terminal Bracketed Paste (`ESC[200~ ... ESC[201~`) |
| `GET` | `/api/sessions/{id}/tail` | Read Shadow VT plain-text (`strip_ansi=true`, via `libghostty-vt` `Format::Plain`) or bounded raw ANSI scrollback tail (`SessionTailResponse`) for headless CLI/MCP inspection |
| `GET` | `/api/sessions/{id}/history` | Read full clean plain-text terminal history up to the `10 MiB` Shadow VT scrollback cap (`SessionHistoryResponse`) for UI `Open Full History` inspection |
| `GET` | `/api/sessions/{id}/fs/list?path=...` | Browse files in the Session's `<node, root_path>` via `NodeCore` + `SafePath` (works even when `stopped`) |
| `GET` | `/api/sessions/{id}/fs/read?path=...` | Preview file content (512 KiB cap & binary detection) in the Session's directory |
| `GET` | `/api/sessions/{id}/fs/raw?path=...` | Stream raw workspace media/binary asset with HTTP `Range` support (10 MiB buffered images via `MAX_RAW_FILE_BYTES`; up to 512 MiB `Range`-streamed PDF/video/audio via `MAX_STREAM_FILE_BYTES`, safe relative path, Local or Harbor Node) |
| `GET` | `/api/sessions/{id}/fs/gallery-asset?path=...` | Stream HTML preview local image/media asset under the same workspace root confinement as `fs/raw` |
| `GET` | `/api/sessions/{id}/fs/files?q=...&limit=80` | Fuzzy file listing for Quick Open across workspace directories (Local or Harbor Node) |
| `GET` | `/api/sessions/{id}/fs/search?q=...&case_sensitive=false&regex=false&limit=100` | Full-text workspace search via `rg` with pure-Rust fallback (Local or Harbor Node) |
| `POST` | `/api/sessions/{id}/fs/write` | Write modified text file content (`FsWriteRequest`, 1 MiB cap, rejects `.git`) in PreviewStage CodeMirror edit mode |
| `POST` | `/api/sessions/{id}/fs/paste-image` | Save a clipboard-pasted image (`image/png` etc., 10 MiB cap) to `/tmp/harbor-paste/<sid>/` for TUI injection |
| `GET` | `/api/sessions/{id}/git/status` | Multi-repo Git status for the Session's directory (`local` or `remote_daemon`) |
| `GET` | `/api/sessions/{id}/git/diff?repo=...&file=...&staged=false` | Unified diff for a repo or file in the Session's directory |
| `GET` | `/api/sessions/{id}/git/structured-diff?repo=...&file=...&staged=false&commit=...` | Structured per-file before/after diff (`GitStructuredDiffResponse`, capped at 40 files / 256 KiB per side) for CodeMirror Merge views |
| `GET` | `/api/sessions/{id}/git/file-changes?path=...` | Working-tree 1-based line change map (`added`, `modified`, `deleted_after`) against `HEAD` for editor/preview gutter markers |
| `GET` | `/api/sessions/{id}/git/log?repo=...&limit=15` | Recent commits (`GitCommitEntry[]`) for a repository in the Session's workspace |
| `GET` | `/api/sessions/{id}/git/commit-diff?repo=...&commit=<sha>` | Full unified commit patch (`git show --stat --patch`) for a specific commit |
| `GET` | `/api/sessions/{id}/git/branches?repo=...` | List local branches (`refs/heads`) sorted by committer date + detached HEAD status |
| `POST` | `/api/sessions/{id}/git/stage` | Stage specific paths or all changes (`GitStageRequest`) |
| `POST` | `/api/sessions/{id}/git/unstage` | Unstage specific paths or all staged changes, supporting unborn HEAD (`GitStageRequest`) |
| `POST` | `/api/sessions/{id}/git/discard` | Discard working-tree changes or remove an untracked file (`GitDiscardRequest`) |
| `POST` | `/api/sessions/{id}/git/commit` | Commit staged changes (or stage all first when `stage_all: true`) (`GitCommitRequest`) |
| `POST` | `/api/sessions/{id}/git/checkout` | Switch to or create a branch (`GitCheckoutRequest`) |
| `POST` | `/api/sessions/{id}/git/sync` | Synchronize with remotes (`fetch` / `pull` / `push`, `GitSyncRequest`) |
| `GET` | `/api/sessions/{id}/forwards` | List SSH local port forward rules & deduplicated live tunnel state for `(ssh_host, root_path)` |
| `POST` | `/api/sessions/{id}/forwards/{name}/start` | Start a managed `ssh -N -L` tunnel for the Session's `(ssh_host, root_path)` |
| `POST` | `/api/sessions/{id}/forwards/{name}/stop` | Stop an active `ssh -N -L` tunnel for the Session's `(ssh_host, root_path)` |
| `POST` | `/api/hooks/agent` | Receive L1 CLI lifecycle hooks (`AgentHookRequest`: required `session_id`, `generation`, `state`, plus optional `turn_id` / `request_id` / `result` / `message` / `title`) |
| `POST` | `/node/shutdown` | Request graceful shutdown of a `--mode node` worker (Bearer-authenticated) |
| `*` | `/node/{health,shutdown,discover,fs/{list,read,raw,gallery-asset,files,search,write,paste-image},git/*,sessions*,sessions/{id}/{history,snapshot},hooks/agent,ws}` | Internal Bearer-authenticated `NodeCore` endpoints used by Hub `RemoteNodeClient` (`Authorization: Bearer <token>`) |

## 3. Three-Layer Agent State & OSC Protocol

The execution owner (local Hub `NodeCore` or Remote Node) creates a new UUID `generation` on each spawn, including restart of the same Session ID. `SessionSummary` carries **mandatory** `facts: SessionFacts` and `capabilities: SessionCapabilities`, while WebSocket `session_state_changed` events carry `{ type, session_id, facts }` (no `capabilities`). Protocol v5 extends v4's mandatory `facts` contract with Shadow VT snapshot synchronization and credit flow control (see [ADR 0006](adr/0006-shadow-vt-snapshot-and-compressed-ws-transport.md)). State changes also feed `TurnTransition` events in daemon internals for Phase 2 coordination.

```
facts = { generation, seq, process: running | stopped | exited, exit_code?,
  turn: unknown | working | needs_input | approval | blocked | idle | ended,
  source: none | hook | osc7501, turn_id?, request_id?,
  last_turn_outcome?: { id, result: finished | failed | interrupted, at_ms },
  activity?: { last_input_ms?, last_output_ms? } }
```

`seq` orders snapshots **within** a generation. All timestamps are Unix milliseconds. Outcomes have stable owner-issued IDs; `finished` confirms a turn boundary, not task success. Explicit idle or clear retains the last outcome. `needs_input`, `blocked`, and clear use legacy `idle`, never `waiting_approval`. Stopping/exiting closes active requests and rejects later semantic events. Receiving bytes, submitting a paste, typing, and PTY silence don't start a turn or resolve a request. Activity-only updates are coalesced; shells with no explicit evidence have `turn: unknown` even when the legacy activity indicator alternates between `working` and `idle`.

- **Hook:** Local and Node PTYs inject `HARBOR_SESSION_ID`, `HARBOR_GENERATION` and `HARBOR_HOOK_URL`. The Claude preset registers invocation-local `UserPromptSubmit` and `Stop` commands sending `session_id`, `generation`, and `state` (`working` / `ended`). They neither forward hook stdin nor write user configuration. `harbor hook` includes the generation from `HARBOR_GENERATION` and translates CLI aliases (`waiting_approval` → `approval`, `done` → `ended`). `POST /api/hooks/agent` requires `session_id`, `generation`, and `state` (`TurnState`: `unknown | working | needs_input | approval | blocked | idle | ended`), plus optional `turn_id`, `request_id`, `result` (`finished | failed | interrupted`), `message`, and `title`. Omitting `generation` is rejected with HTTP `422 Unprocessable Entity` so stale hooks from a superseded generation cannot leak across restarts. Only lifecycle code establishes `stopped`/`exited`.

```json
// POST /api/hooks/agent (Protocol v4 request payload)
{
  "session_id": "11111111-1111-4111-8111-111111111111",
  "generation": "22222222-2222-4222-8222-222222222222",
  "state": "working",
  "turn_id": "turn-1",
  "title": "Fixing tunnel rebuild"
}
```

```json
// WS /ws server event: session_state_changed
{
  "type": "session_state_changed",
  "session_id": "11111111-1111-4111-8111-111111111111",
  "facts": {
    "generation": "22222222-2222-4222-8222-222222222222",
    "seq": 3,
    "process": "running",
    "turn": "ended",
    "source": "hook",
    "turn_id": "turn-1",
    "last_turn_outcome": {
      "id": "outcome-1",
      "result": "finished",
      "at_ms": 1760000000000
    }
  }
}
```
- **OSC:** Standard OSC 0/2 updates eligible unlocked titles. OSC 7501 supports Harbor semicolon fields and native colon fields. Native message fields are not needed to classify a turn and are not forwarded. Local/Node agy preset processes receive `AGY_CLI_OSC7501=on`; the probe `7501;?` is not answered. OSC 9/777 emits a generic notification, not a semantic transition. OSC 8 and OSC 52 remain frontend concerns.
- **Conflicts:** Claude prefers observed hooks for starts/ends; Codex/agy prefer observed structured OSC. A repeated identified end or outstanding request emits one notification. A new explicit start allows another completion notification. Without a reliable start or provider ID, repeated primary-source Stops remain ambiguous and retain their native notifications. Ordinary output, activity-only updates and process exit do not emit completion notifications.
- **Node transport:** Hub forwards live state/notification events and reads owner snapshots via `/node/sessions`. A failed list preserves the last known remote snapshot in the live Hub; use `nodes_changed` and runtime status to mark connectivity, not a fabricated `stopped`/`exited` event. Refresh snapshots on WS connection or Node connectivity change; never replay desktop notifications from snapshots. A live Node retains its generation across reconnections. SSH sessions run inside the auto-bootstrapped remote `harbor-daemon --mode node` and receive the same `HARBOR_SESSION_ID`, `HARBOR_GENERATION`, and `HARBOR_HOOK_URL` (pointing to the node's local hook endpoint) as direct Remote Nodes.

## 4. WebSocket Data Plane (`/ws` & `/node/ws`)

The `/ws` and `/node/ws` endpoints use `yawc` with RFC 7692 `permessage-deflate` compression (`zlib` + `context_takeover`) and multiplex JSON control/status events (Text frames) alongside high-throughput terminal PTY streams (Binary frames) under a 3-lane biased priority scheduler (`Control > Focused PTY > Background PTY`) and per-session credit flow control (`96 KiB` high / `16 KiB` low watermark; slow clients lagging `>512 KiB` recover cleanly via a fresh Shadow VT `Snapshot`). Handshake order is fixed: the daemon subscribes to broadcasts before emitting `hello { version, protocol_version: 5 }`; clients validate `protocol_version === 5` before marking ready and fetching initial REST snapshots.

### Text Frames (`WsServerEvent` / `WsClientEvent`)
- Client → Server:
  - `ping`: Keepalive heartbeat (must be answered by matching `pong`, not ordinary PTY traffic)
  - `subscribe_session` (optional `from_offset`, optional `max_rows`): 3-tier attach/resume returning `pty_sync { session_id, kind ("snapshot" | "delta"), start_offset, end_offset, reset, cols, rows, snapshot_bytes, snapshot_rows, total_rows, truncated_history }`, followed by `snapshot_bytes` of compact `libghostty-vt` `Format::Vt` state (default `1,000` rows; explicit `max_rows` expands inline up to `10,000` rows) or warm raw deltas from the `512 KiB` ring, then `4 ms` coalesced live output; if a `PtyResize` triggers an `\x1b[3J`/burst (`>48 KiB`) redraw storm on the PTY owner, the stream absorbs the intermediate clear/replay frames into the Shadow VT and swaps once via a compact `PtySync(Snapshot)` instead of saturating the wire with raw clear-and-reprint bursts
  - `unsubscribe_session`: Detaches the client view without killing the daemon-owned PTY process
  - `pty_ack { session_id, consumed_bytes }`: Returns flow-control credits after frontend `term.write(chunk, cb)` completes (~`8 KiB` threshold)
  - `focus_session { session_id? }`: Marks the actively focused session so outbound PTY priority favors the user's visible foreground terminal
- Server → Client:
  - `hello`, `pong`, `projects_changed`, `sessions_changed`, `session_state_changed`, `session_title_changed`, `port_forwards_changed`, `nodes_changed`, `resync_required`, `pty_sync`, `pty_input_error`, `session_notification`

### Binary Frames (PTY Multiplexing)
```text
+------------+------------------+---------------------------+
| 1 byte     | 16 bytes         | N bytes                   |
| FrameType  | Session UUID     | Raw payload               |
+------------+------------------+---------------------------+
```
- `0x01`: `PtyOutput` (Daemon → Client, raw VT bytes)
- `0x02`: `PtyInput` (Client → Daemon, UTF-8 / VT keystrokes)
- `0x03`: `PtyResize` (Client → Daemon, `[cols: u16 BE][rows: u16 BE]`)
