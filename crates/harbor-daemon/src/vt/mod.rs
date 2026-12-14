pub mod ghostty;

use std::sync::mpsc::{self, RecvTimeoutError, Sender, SyncSender};
use std::time::{Duration, Instant};

use bytes::Bytes;
use tokio::sync::oneshot;

pub use self::ghostty::{
    DEFAULT_VT_MAX_SCROLLBACK_BYTES, GhosttyVtEmulator, clamp_snapshot_max_rows,
};

pub const SYNC_OUTPUT_WAIT_MS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VtSnapshot {
    pub bytes: Bytes,
    pub cols: u16,
    pub rows: u16,
    pub snapshot_rows: u32,
    pub total_rows: u32,
    pub truncated_history: bool,
    pub in_alt_screen: bool,
    pub applied_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VtPlainHistory {
    pub content: String,
    pub total_lines: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VtFeedResult {
    pub pty_replies: Vec<Vec<u8>>,
    pub exited_sync_output: bool,
}

pub trait TerminalEmulator {
    fn feed(&mut self, bytes: &[u8]) -> VtFeedResult;
    fn resize(&mut self, cols: u16, rows: u16);
    fn snapshot_vt(&self, max_rows: u32) -> VtSnapshot;
    fn export_plain(&self, max_bytes: Option<usize>) -> VtPlainHistory;
    fn in_sync_output(&self) -> bool;
}

enum VtCommand {
    Feed {
        bytes: Bytes,
        end_offset: u64,
        reply: Option<SyncSender<VtFeedResult>>,
    },
    Resize {
        cols: u16,
        rows: u16,
        reply: Option<oneshot::Sender<()>>,
    },
    Snapshot {
        max_rows: u32,
        wait_sync_ms: u64,
        reply: oneshot::Sender<VtSnapshot>,
    },
    ExportPlain {
        max_bytes: Option<usize>,
        reply: oneshot::Sender<VtPlainHistory>,
    },
}

struct PendingSnapshot {
    deadline: Instant,
    max_rows: u32,
    reply: oneshot::Sender<VtSnapshot>,
}

/// Cloneable async + blocking handle to a single-thread `!Send + !Sync` Shadow VT actor.
#[derive(Clone)]
pub struct VtActorHandle {
    tx: Sender<VtCommand>,
}

impl VtActorHandle {
    pub fn spawn(
        label: &str,
        cols: u16,
        rows: u16,
        max_scrollback_bytes: usize,
    ) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<VtCommand>();
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let thread_name = format!("harbor-vt-{}", &label[..label.len().min(8)]);
        std::thread::Builder::new()
            .name(thread_name)
            .spawn(move || {
                let mut emu = match GhosttyVtEmulator::new(cols, rows, max_scrollback_bytes) {
                    Ok(e) => {
                        let _ = init_tx.send(Ok(()));
                        e
                    }
                    Err(err) => {
                        let _ = init_tx.send(Err(err));
                        return;
                    }
                };
                run_vt_actor_loop(&mut emu, rx);
            })
            .map_err(|e| format!("Failed to spawn Shadow VT actor thread: {e}"))?;

        init_rx
            .recv()
            .map_err(|_| "Shadow VT actor terminated during init".to_string())??;

        Ok(Self { tx })
    }

    /// Synchronously feeds PTY output into the VT actor from the blocking PTY reader thread.
    pub fn feed_blocking(&self, bytes: Bytes, end_offset: u64) -> VtFeedResult {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self
            .tx
            .send(VtCommand::Feed {
                bytes,
                end_offset,
                reply: Some(reply_tx),
            })
            .is_err()
        {
            return VtFeedResult::default();
        }
        reply_rx.recv().unwrap_or_default()
    }

    pub fn resize_blocking(&self, cols: u16, rows: u16) {
        let _ = self.tx.send(VtCommand::Resize {
            cols,
            rows,
            reply: None,
        });
    }

    #[allow(dead_code)]
    pub async fn resize(&self, cols: u16, rows: u16) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(VtCommand::Resize {
                cols,
                rows,
                reply: Some(reply_tx),
            })
            .is_ok()
        {
            let _ = reply_rx.await;
        }
    }

    pub async fn snapshot_vt(&self, max_rows: u32) -> Result<VtSnapshot, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(VtCommand::Snapshot {
                max_rows,
                wait_sync_ms: SYNC_OUTPUT_WAIT_MS,
                reply: reply_tx,
            })
            .map_err(|_| "Shadow VT actor closed".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Shadow VT snapshot cancelled".to_string())
    }

    pub async fn export_plain(&self, max_bytes: Option<usize>) -> Result<VtPlainHistory, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(VtCommand::ExportPlain {
                max_bytes,
                reply: reply_tx,
            })
            .map_err(|_| "Shadow VT actor closed".to_string())?;
        reply_rx
            .await
            .map_err(|_| "Shadow VT plain export cancelled".to_string())
    }
}

fn finish_snapshot<E: TerminalEmulator>(emu: &E, applied_offset: u64, max_rows: u32) -> VtSnapshot {
    let mut snap = emu.snapshot_vt(max_rows);
    snap.applied_offset = applied_offset;
    snap
}

fn flush_ready_snapshots<E: TerminalEmulator>(
    emu: &E,
    applied_offset: u64,
    pending: &mut Vec<PendingSnapshot>,
    now: Instant,
) {
    let settled = !emu.in_sync_output();
    let mut i = 0;
    while i < pending.len() {
        if settled || now >= pending[i].deadline {
            let item = pending.swap_remove(i);
            let _ = item
                .reply
                .send(finish_snapshot(emu, applied_offset, item.max_rows));
        } else {
            i += 1;
        }
    }
}

fn run_vt_actor_loop<E: TerminalEmulator>(emu: &mut E, rx: mpsc::Receiver<VtCommand>) {
    let mut applied_offset: u64 = 0;
    let mut pending: Vec<PendingSnapshot> = Vec::new();

    loop {
        let cmd = if pending.is_empty() {
            match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            }
        } else {
            let now = Instant::now();
            flush_ready_snapshots(emu, applied_offset, &mut pending, now);
            if pending.is_empty() {
                continue;
            }
            let earliest = pending.iter().map(|p| p.deadline).min().unwrap_or(now);
            let wait = earliest.saturating_duration_since(now);
            match rx.recv_timeout(wait) {
                Ok(c) => c,
                Err(RecvTimeoutError::Timeout) => {
                    flush_ready_snapshots(emu, applied_offset, &mut pending, Instant::now());
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        };

        match cmd {
            VtCommand::Feed {
                bytes,
                end_offset,
                reply,
            } => {
                let res = emu.feed(&bytes);
                applied_offset = applied_offset.max(end_offset);
                if let Some(r) = reply {
                    let _ = r.send(res);
                }
                if !pending.is_empty() {
                    flush_ready_snapshots(emu, applied_offset, &mut pending, Instant::now());
                }
            }
            VtCommand::Resize { cols, rows, reply } => {
                emu.resize(cols, rows);
                if let Some(r) = reply {
                    let _ = r.send(());
                }
            }
            VtCommand::Snapshot {
                max_rows,
                wait_sync_ms,
                reply,
            } => {
                if !emu.in_sync_output() || wait_sync_ms == 0 {
                    let _ = reply.send(finish_snapshot(emu, applied_offset, max_rows));
                } else {
                    pending.push(PendingSnapshot {
                        deadline: Instant::now() + Duration::from_millis(wait_sync_ms),
                        max_rows,
                        reply,
                    });
                }
            }
            VtCommand::ExportPlain { max_bytes, reply } => {
                let _ = reply.send(emu.export_plain(max_bytes));
            }
        }
    }

    for item in pending {
        let _ = item
            .reply
            .send(finish_snapshot(emu, applied_offset, item.max_rows));
    }
}

#[cfg(test)]
mod tests {
    use super::ghostty::DEFAULT_SNAPSHOT_MAX_ROWS;
    use super::*;
    use std::time::Duration;

    #[test]
    fn snapshot_waits_nonblocking_for_mode_2026_close_then_resolves_cleanly() {
        let vt =
            VtActorHandle::spawn("test-2026", 80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        vt.feed_blocking(Bytes::from_static(b"\x1b[?2026hFrameA"), 14);

        let vt_snap = vt.clone();
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let handle = std::thread::spawn(move || {
            let snap = rt
                .block_on(vt_snap.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS))
                .unwrap();
            let _ = done_tx.send(snap);
        });

        std::thread::sleep(Duration::from_millis(12));
        assert!(
            done_rx.try_recv().is_err(),
            "snapshot must wait while Mode 2026 is held open"
        );

        vt.feed_blocking(Bytes::from_static(b"FrameB\x1b[?2026l"), 28);
        let snap = done_rx
            .recv_timeout(Duration::from_millis(200))
            .expect("snapshot should resolve immediately on ?2026l");
        handle.join().unwrap();
        assert_eq!(snap.applied_offset, 28);
        let text = String::from_utf8_lossy(&snap.bytes);
        assert!(text.contains("FrameAFrameB"), "got {text:?}");
    }

    #[test]
    fn snapshot_timeout_appends_mode_2026_reset_epilogue() {
        let vt =
            VtActorHandle::spawn("test-timeout", 80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        vt.feed_blocking(Bytes::from_static(b"\x1b[?2026hStuck"), 13);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let started = Instant::now();
        let snap = rt
            .block_on(vt.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS))
            .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(45));
        assert!(snap.bytes.ends_with(b"\x1b[?2026l"));
    }
}
