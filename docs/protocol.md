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
  "protocol_version": 1,
  "started_at": "2026-12-01T00:00:00Z"
}
```

## 2. HTTP Control Plane (`/api/*`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Daemon health, version, PID, uptime, protocol version |
| `GET` | `/api/presets` | Built-in and configured TUI agent presets (`claude-code`, `codex`, `agy`, `shell`) |
| `GET` | `/api/ssh/hosts` | Concrete host aliases discovered from `~/.ssh/config` |
| `GET` | `/api/projects` | List registered projects with auto-discovered Git repos & `.harbor.toml` remotes |
| `POST` | `/api/projects` | Register a local folder as a Project (`root_path`, optional `name`) |
| `DELETE` | `/api/projects/{id}` | Unregister a Project, stop its sessions and SSH forwards (never deletes files on disk) |
| `GET` | `/api/projects/{id}/fs/list?path=...&remote_id=...` | List directory entries via `WorkspaceFs` (Local FS or zero-invasion SFTP when `remote_id` is set) |
| `GET` | `/api/projects/{id}/fs/read?path=...&remote_id=...` | Read file preview content (512 KiB cap & binary detection, Local or SFTP) |
| `GET` | `/api/projects/{id}/git/status` | Multi-repo aggregated Git status across all discovered repos (`porcelain=v2`) |
| `GET` | `/api/projects/{id}/git/diff?repo=...&file=...&staged=false` | Unified diff for a repo or single file (synthesizes unified diff for untracked files) |
| `GET` | `/api/projects/{id}/remotes/{remote_id}/forwards` | List configured SSH local port forward rules & live tunnel status |
| `POST` | `/api/projects/{id}/remotes/{remote_id}/forwards/{name}/start` | Start a managed `ssh -N -L` local port forward tunnel |
| `POST` | `/api/projects/{id}/remotes/{remote_id}/forwards/{name}/stop` | Stop an active SSH local port forward tunnel |
| `GET` | `/api/sessions?project_id=...` | List active daemon-owned PTY sessions |
| `POST` | `/api/sessions` | Spawn a persistent POSIX PTY session (local preset/command or `remote_target_id` SSH shell) |
| `DELETE` | `/api/sessions/{id}` | Terminate a running PTY session |
| `POST` | `/api/sessions/{id}/paste` | Inject text into a PTY via terminal Bracketed Paste (`ESC[200~ ... ESC[201~`) |
| `POST` | `/api/hooks/agent` | Receive L1 CLI lifecycle hooks (`working` / `waiting_approval` / `idle` / `done`) |

## 3. Three-Layer Agent State & OSC Protocol

1. **L1 (Native CLI Hooks)**: Managed local PTYs inject `HARBOR_SESSION_ID` and `HARBOR_HOOK_URL`. CLIs or wrapper hooks can call `harbor hook <working|waiting_approval|idle|done> [--message "..."]` (or POST directly to `/api/hooks/agent`).
2. **L2 (Bypass `vte` OSC Scanner)**: Daemon PTY reader inspects output streams for:
   - `OSC 7501 ; state=<working|waiting_approval|idle|done> [; msg=<text>]`
   - `OSC 9 ; <message>` & `OSC 777 ; notify ; <title> ; <body>` (emits `session_notification` and infers `waiting_approval` / `done` from notification text)
3. **L3 (Generic Fallback)**: 3-second output idle watchdog (`working` ↔ `idle`) and process exit status (`exited`).

## 4. WebSocket Data Plane (`/ws`)

The `/ws` endpoint multiplexes JSON control/status events (Text frames) and high-throughput terminal PTY streams (Binary frames) over a single connection.

### Text Frames (`WsServerEvent` / `WsClientEvent`)
- Client → Server:
  - `ping`: Keepalive heartbeat
  - `subscribe_session`: Replays up to 2 MiB of buffered PTY scrollback as chunked Binary `0x01` frames, then streams 4 ms coalesced live output
  - `unsubscribe_session`: Detaches the client view without killing the daemon-owned PTY process
- Server → Client:
  - `hello`, `pong`, `projects_changed`, `sessions_changed`, `session_state_changed`, `port_forwards_changed`, `session_notification`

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
