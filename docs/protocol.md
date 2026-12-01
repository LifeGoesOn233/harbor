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
| `GET` | `/api/projects` | List registered projects with auto-discovered Git repos & `.harbor.toml` remotes |
| `POST` | `/api/projects` | Register a local folder as a Project (`root_path`, optional `name`) |
| `DELETE` | `/api/projects/{id}` | Unregister a Project and stop its managed sessions (never deletes files on disk) |
| `GET` | `/api/projects/{id}/fs/list?path=...` | List directory entries via `WorkspaceFs` |
| `GET` | `/api/projects/{id}/fs/read?path=...` | Read file preview content (512 KiB cap & binary detection) |
| `GET` | `/api/projects/{id}/git/status` | Multi-repo aggregated Git status across all discovered repos (`porcelain=v2`) |
| `GET` | `/api/projects/{id}/git/diff?repo=...&file=...&staged=false` | Unified diff for a repo or single file (synthesizes unified diff for untracked files) |
| `GET` | `/api/sessions?project_id=...` | List active daemon-owned PTY sessions |
| `POST` | `/api/sessions` | Spawn a persistent POSIX PTY session (`claude`, `codex`, `agy`, `shell`, or custom command) |
| `DELETE` | `/api/sessions/{id}` | Terminate a running PTY session |
| `POST` | `/api/sessions/{id}/paste` | Inject text into a PTY via terminal Bracketed Paste (`ESC[200~ ... ESC[201~`) |
| `POST` | `/api/hooks/agent` | *(Phase 2)* Receive native CLI lifecycle hooks (`working` / `waiting_approval` / `done`) |

## 3. WebSocket Data Plane (`/ws`)

The `/ws` endpoint multiplexes JSON control/status events (Text frames) and high-throughput terminal PTY streams (Binary frames) over a single connection.

### Text Frames (`WsServerEvent` / `WsClientEvent`)
- Client → Server:
  - `ping`: Keepalive heartbeat
  - `subscribe_session`: Replays up to 2 MiB of buffered PTY scrollback as a Binary `0x01` frame, then streams live output
  - `unsubscribe_session`: Detaches the client view without killing the daemon-owned PTY process
- Server → Client:
  - `hello`, `pong`, `projects_changed`, `sessions_changed`, `session_state_changed`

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
