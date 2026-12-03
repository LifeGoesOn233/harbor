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
| `GET` | `/api/ssh/hosts` | Concrete host aliases discovered from `~/.ssh/config` |
| `GET` | `/api/projects` | List logical Projects with remembered quick `locations` |
| `POST` | `/api/projects` | Create an abstract Project (`name`) with optional initial `(node, root_path)` |
| `DELETE` | `/api/projects/{id}` | Delete a Project, stop its sessions and clean up SSH forwards (never deletes files on disk) |
| `GET` | `/api/sessions?project_id=...` | List merged live (`local` + `remote_daemon`) and persisted `stopped` sessions |
| `POST` | `/api/sessions` | Spawn & persist a Session bound directly to `<node, root_path>` (Local, SSH, or Harbor Node) |
| `POST` | `/api/sessions/{id}/stop` | Stop the underlying PTY process while keeping the persisted Session (`stopped`) browsable |
| `POST` | `/api/sessions/{id}/restart` | Respawn a stopped/exited Session with its original `id`, `<node, root_path>`, and optional `resume: true` |
| `DELETE` | `/api/sessions/{id}` | Terminate PTY if live and permanently delete the Session record |
| `POST` | `/api/sessions/{id}/paste` | Inject text into a PTY via terminal Bracketed Paste (`ESC[200~ ... ESC[201~`) |
| `GET` | `/api/sessions/{id}/fs/list?path=...` | Browse files in the Session's `<node, root_path>` (Local FS, SSH SFTP, or Harbor Node — works even when `stopped`) |
| `GET` | `/api/sessions/{id}/fs/read?path=...` | Preview file content (512 KiB cap & binary detection) in the Session's directory |
| `GET` | `/api/sessions/{id}/git/status` | Multi-repo Git status for the Session's directory (`local` or `remote_daemon`) |
| `GET` | `/api/sessions/{id}/git/diff?repo=...&file=...&staged=false` | Unified diff for a repo or file in the Session's directory |
| `GET` | `/api/sessions/{id}/forwards` | List SSH local port forward rules & deduplicated live tunnel state for `(ssh_host, root_path)` |
| `POST` | `/api/sessions/{id}/forwards/{name}/start` | Start a managed `ssh -N -L` tunnel for the Session's `(ssh_host, root_path)` |
| `POST` | `/api/sessions/{id}/forwards/{name}/stop` | Stop an active `ssh -N -L` tunnel for the Session's `(ssh_host, root_path)` |
| `POST` | `/api/hooks/agent` | Receive L1 CLI lifecycle hooks (`working` / `waiting_approval` / `idle` / `done`) |
| `*` | `/node/{health,discover,fs/*,git/*,sessions*,hooks/agent,ws}` | Internal Node worker endpoints used by Hub `RemoteNodeClient` |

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
