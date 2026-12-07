# Harbor Daemon Protocol Specification

`harbor-daemon` exposes a local control plane (HTTP/JSON) and a real-time data plane (WebSocket) bound strictly to `127.0.0.1` by default (default port `4747`, configurable via `HARBOR_PORT` or `--port`).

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
  "version": "0.1.0",
  "protocol_version": 3,
  "mode": "hub",
  "started_at": "2026-12-01T00:00:00Z"
}
```

## 2. HTTP Control Plane (`/api/*` & `/node/*`)

A single `harbor-daemon` binary supports `--mode hub` (default) and `--mode node` (`HARBOR_MODE`):
- **Hub (`--mode hub`)**: Persists abstract `Project` + remembered `locations` + durable `Session` metadata (each bound to `<NodeRef, root_path>`) in SQLite, owns local PTYs, manages SSH/SFTP + target-deduplicated tunnels, connects to remote `remote_daemon` nodes via deduplicated HTTP + WebSocket clients, and merges live + `stopped` sessions under globally unique UUIDs.
- **Node (`--mode node`)**: Stateless remote worker exposing `/node/*` + `/api/health` (`mode: "node"`). Owns remote PTYs in memory keyed by Hub-assigned `session_id` UUIDs so Hub restarts transparently re-sync live remote sessions and replay their scrollback buffers.

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Daemon health, version, PID, uptime, `protocol_version: 3`, `mode` (`hub` \| `node`) |
| `GET` | `/api/fonts` | Local installed font families (`fc-list`, prioritizing Nerd Font / monospace faces) |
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
| `DELETE` | `/api/projects/{id}/icon` | Restore the default icon. Returns `200` with the updated `Project` and `icon_revision: null`. Treat absent revisions from older Hubs as null. |
| `GET` | `/api/sessions?project_id=...` | List merged live (`local` + `remote_daemon`) and persisted `stopped` / `archived` sessions |
| `POST` | `/api/sessions` | Spawn & persist a Session bound directly to `<node, root_path>` (Local, SSH, or Harbor Node) |
| `PATCH` | `/api/sessions/{id}` | Rename (`title`) or archive/unarchive (`archived`) a persisted/live Session (`UpdateSessionRequest`; archiving stops live PTY) |
| `POST` | `/api/sessions/{id}/stop` | Stop the underlying PTY process while keeping the persisted Session (`stopped`) browsable |
| `POST` | `/api/sessions/{id}/restart` | Respawn a stopped/exited Session with its original `id`, `<node, root_path>`, and optional `resume: true` |
| `DELETE` | `/api/sessions/{id}` | Terminate PTY if live and permanently delete the Session record |
| `POST` | `/api/sessions/{id}/paste` | Inject text into a PTY via terminal Bracketed Paste (`ESC[200~ ... ESC[201~`) |
| `GET` | `/api/sessions/{id}/fs/list?path=...` | Browse files in the Session's `<node, root_path>` (Local FS, SSH SFTP, or Harbor Node — works even when `stopped`) |
| `GET` | `/api/sessions/{id}/fs/read?path=...` | Preview file content (512 KiB cap & binary detection) in the Session's directory |
| `GET` | `/api/sessions/{id}/fs/raw?path=...` | Stream raw workspace image/binary asset (10 MiB cap, safe relative path, Local or Harbor Node) |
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
| `POST` | `/api/hooks/agent` | Receive L1 CLI lifecycle hooks (`working` / `waiting_approval` / `idle` / `done` + optional `title`) |
| `*` | `/node/{health,discover,fs/*,git/*,sessions*,hooks/agent,ws}` | Internal Node worker endpoints used by Hub `RemoteNodeClient` |

## 3. Three-Layer Agent State & OSC Protocol

1. **L1 (Native CLI Hooks)**: Managed local PTYs inject `HARBOR_SESSION_ID` and `HARBOR_HOOK_URL`. CLIs or wrapper hooks can call `harbor hook <working|waiting_approval|idle|done> [--message "..."] [--title "..."]` (or POST directly to `/api/hooks/agent`).
2. **L2 (Bypass `vte` OSC Scanner)**: Daemon PTY reader inspects output streams for:
   - `OSC 0 / 2 ; <title>` (updates `LocalAgentTui` as well as non-shell `RemoteNodePty` / `RemoteSshShell` agent Session titles dynamically unless manually locked by user rename; strips transient spinner glyphs and ignores bare shell prompt titles so shell preexec never clobbers `Shell`/`SSH` tabs)
   - `OSC 7501 ; state=<working|waiting_approval|idle|done> [; msg=<text>] [; title=<text>]` (Harbor status + title protocol)
   - `OSC 9 ; <message>` & `OSC 777 ; notify ; <title> ; <body>` (emits `session_notification` and infers `waiting_approval` / `done` from notification text)
   - Note: Frontend `xterm.js` also handles write-only **OSC 52** clipboard copy & **OSC 8** hyperlinks (`Unicode11Addon`).
3. **L3 (Generic Fallback)**: 3-second output idle watchdog (`working` ↔ `idle`) and process exit status (`exited`).

## 4. WebSocket Data Plane (`/ws`)

The `/ws` endpoint multiplexes JSON control/status events (Text frames) and high-throughput terminal PTY streams (Binary frames) over a single connection.

### Text Frames (`WsServerEvent` / `WsClientEvent`)
- Client → Server:
  - `ping`: Keepalive heartbeat
  - `subscribe_session`: Replays up to 2 MiB of buffered PTY scrollback as chunked Binary `0x01` frames, then streams 4 ms coalesced live output
  - `unsubscribe_session`: Detaches the client view without killing the daemon-owned PTY process
- Server → Client:
  - `hello`, `pong`, `projects_changed`, `sessions_changed`, `session_state_changed`, `session_title_changed`, `port_forwards_changed`, `session_notification`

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
