use bytes::Bytes;
use ghostty_vt::fmt::{Format, Formatter, FormatterOptions};
use ghostty_vt::screen::Screen;
use ghostty_vt::selection::Selection;
use ghostty_vt::terminal::{Mode, Point, PointCoordinate};
use ghostty_vt::{Event, Terminal, TerminalOptions};

use super::{TerminalEmulator, VtFeedResult, VtPlainHistory, VtSnapshot};

pub const DEFAULT_VT_MAX_SCROLLBACK_BYTES: usize = 10 * 1024 * 1024;
pub const DEFAULT_SNAPSHOT_MAX_ROWS: u32 = 1_000;
pub const MAX_INLINE_SNAPSHOT_ROWS: u32 = 10_000;

pub fn clamp_snapshot_max_rows(max_rows: Option<u32>) -> u32 {
    max_rows
        .unwrap_or(DEFAULT_SNAPSHOT_MAX_ROWS)
        .clamp(1, MAX_INLINE_SNAPSHOT_ROWS)
}

/// Tracks CSI sequences across chunk boundaries for:
/// 1) Primary -> Alternate screen entry (`?1049h` / `?1047h` / `?47h`), so primary scrollback can be cached right before switch.
/// 2) `DECSCUSR` cursor style (`CSI Ps SP q`), because libghostty-vt Formatter does not emit DECSCUSR.
#[derive(Debug, Default)]
struct SequencePreScanner {
    state: ScanState,
    buf: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum ScanState {
    #[default]
    Ground,
    Esc,
    Csi,
}

enum ScanEvent {
    AltScreenEnterAt(usize),
    CursorStyle(u8),
}

impl SequencePreScanner {
    fn scan_next_alt_enter(&mut self, bytes: &[u8], start: usize) -> Vec<ScanEvent> {
        let mut events = Vec::new();
        for (rel_idx, &b) in bytes[start..].iter().enumerate() {
            let idx = start + rel_idx;
            match self.state {
                ScanState::Ground => {
                    if b == 0x1b {
                        self.state = ScanState::Esc;
                    } else if b == 0x9b {
                        self.state = ScanState::Csi;
                        self.buf.clear();
                    }
                }
                ScanState::Esc => {
                    if b == b'[' {
                        self.state = ScanState::Csi;
                        self.buf.clear();
                    } else if b != 0x1b {
                        self.state = ScanState::Ground;
                    }
                }
                ScanState::Csi => {
                    if (0x20..=0x3f).contains(&b) {
                        if self.buf.len() < 48 {
                            self.buf.push(b);
                        }
                    } else if (0x40..=0x7e).contains(&b) {
                        if b == b'h' && self.is_private_alt_enter() {
                            events.push(ScanEvent::AltScreenEnterAt(idx));
                        } else if b == b'q'
                            && self.buf.last() == Some(&b' ')
                            && let Some(style) = parse_decscusr(&self.buf[..self.buf.len() - 1])
                        {
                            events.push(ScanEvent::CursorStyle(style));
                        }
                        self.state = ScanState::Ground;
                        self.buf.clear();
                    } else {
                        self.state = ScanState::Ground;
                        self.buf.clear();
                    }
                }
            }
        }
        events
    }

    fn is_private_alt_enter(&self) -> bool {
        let Some(rest) = self.buf.strip_prefix(b"?") else {
            return false;
        };
        if rest.is_empty() {
            return false;
        }
        rest.split(|&c| c == b';')
            .any(|part| matches!(part, b"1049" | b"1047" | b"47"))
    }
}

fn parse_decscusr(params: &[u8]) -> Option<u8> {
    if params.is_empty() {
        return Some(0);
    }
    std::str::from_utf8(params)
        .ok()?
        .parse::<u8>()
        .ok()
        .filter(|&n| n <= 6)
}

pub struct GhosttyVtEmulator {
    term: Terminal,
    cols: u16,
    rows: u16,
    cached_primary_vt: Option<Bytes>,
    cached_primary_plain: Option<String>,
    cursor_style: Option<u8>,
    scanner: SequencePreScanner,
}

impl GhosttyVtEmulator {
    pub fn new(cols: u16, rows: u16, max_scrollback_bytes: usize) -> Result<Self, String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let term = Terminal::new(TerminalOptions {
            cols,
            rows,
            max_scrollback: max_scrollback_bytes,
        })
        .map_err(|e| format!("ghostty Terminal::new failed: {e:?}"))?;

        Ok(Self {
            term,
            cols,
            rows,
            cached_primary_vt: None,
            cached_primary_plain: None,
            cursor_style: None,
            scanner: SequencePreScanner::default(),
        })
    }

    fn is_alt_screen(&self) -> bool {
        matches!(self.term.active_screen(), Ok(Screen::Alternate))
    }

    fn drain_events(&mut self, out: &mut VtFeedResult) {
        for ev in self.term.events() {
            match ev {
                Event::PtyWrite(bytes) => {
                    if !bytes.is_empty() {
                        out.pty_replies.push(bytes);
                    }
                }
                Event::RenderHold(false) => {
                    out.exited_sync_output = true;
                }
                _ => {}
            }
        }
    }

    fn format_vt_slice(
        &self,
        max_rows: u32,
        include_modes: bool,
    ) -> Result<(Vec<u8>, u32, u32), String> {
        let total_rows = self.term.total_rows().unwrap_or(self.rows as usize) as u32;
        if total_rows == 0 || self.cols == 0 {
            return Ok((Vec::new(), 0, 0));
        }

        let in_alt = self.is_alt_screen();
        let selection = if !in_alt && max_rows > 0 && total_rows > max_rows {
            let start_y = total_rows.saturating_sub(max_rows);
            let end_y = total_rows.saturating_sub(1);
            let start_ref = self
                .term
                .grid_ref(Point::Screen(PointCoordinate { x: 0, y: start_y }))
                .ok();
            let end_ref = self
                .term
                .grid_ref(Point::Screen(PointCoordinate {
                    x: self.cols.saturating_sub(1),
                    y: end_y,
                }))
                .ok();
            start_ref
                .zip(end_ref)
                .map(|(s, e)| Selection::new(s, e, false))
        } else {
            None
        };

        let snapshot_rows = if selection.is_some() {
            max_rows.min(total_rows)
        } else {
            total_rows
        };

        let mut opts = FormatterOptions::new()
            .with_format(Format::Vt)
            .with_trim(true)
            .with_modes(include_modes)
            .with_cursor(true)
            .with_style(true)
            .with_hyperlink(true)
            .with_scrolling_region(true)
            .with_palette(false)
            .with_keyboard(include_modes)
            .with_charsets(true);
        if let Some(ref sel) = selection {
            opts = opts.with_selection(sel);
        }

        let mut fmt = Formatter::new(&self.term, opts)
            .map_err(|e| format!("ghostty Formatter::new VT failed: {e:?}"))?;
        let bytes = fmt
            .format_alloc()
            .map_err(|e| format!("ghostty format_alloc VT failed: {e:?}"))?;

        Ok((bytes.as_ref().to_vec(), snapshot_rows, total_rows))
    }

    fn format_plain_slice(&self) -> String {
        let opts = FormatterOptions::new()
            .with_format(Format::Plain)
            .with_unwrap(true)
            .with_trim(true)
            .with_palette(false);
        let Ok(mut fmt) = Formatter::new(&self.term, opts) else {
            return String::new();
        };
        let Ok(raw) = fmt.format_alloc() else {
            return String::new();
        };
        String::from_utf8_lossy(raw.as_ref()).into_owned()
    }

    fn cache_primary_before_alt_enter(&mut self) {
        if self.is_alt_screen() {
            return;
        }
        // Format primary buffer without private modes (`?1000h`, etc.) so they cannot leak into alt-screen.
        if let Ok((raw, _, _)) = self.format_vt_slice(DEFAULT_SNAPSHOT_MAX_ROWS, false) {
            self.cached_primary_vt = Some(Bytes::from(raw));
        }
        let plain = self.format_plain_slice();
        self.cached_primary_plain = if plain.is_empty() { None } else { Some(plain) };
    }
}

impl TerminalEmulator for GhosttyVtEmulator {
    fn feed(&mut self, bytes: &[u8]) -> VtFeedResult {
        let mut out = VtFeedResult::default();
        if bytes.is_empty() {
            return out;
        }

        let events = self.scanner.scan_next_alt_enter(bytes, 0);
        let mut cursor = 0usize;
        for ev in events {
            match ev {
                ScanEvent::CursorStyle(style) => {
                    self.cursor_style = Some(style);
                }
                ScanEvent::AltScreenEnterAt(final_idx) => {
                    if !self.is_alt_screen() {
                        if final_idx > cursor {
                            self.term.vt_write(&bytes[cursor..final_idx]);
                            self.drain_events(&mut out);
                        }
                        self.cache_primary_before_alt_enter();
                        self.term.vt_write(&bytes[final_idx..=final_idx]);
                        self.drain_events(&mut out);
                        cursor = final_idx + 1;
                    }
                }
            }
        }

        if cursor < bytes.len() {
            self.term.vt_write(&bytes[cursor..]);
            self.drain_events(&mut out);
        }

        if !self.is_alt_screen() {
            self.cached_primary_vt = None;
            self.cached_primary_plain = None;
        }

        out
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        let cols = cols.max(1);
        let rows = rows.max(1);
        if cols == self.cols && rows == self.rows {
            return;
        }
        if self.term.resize(cols, rows, 0, 0).is_ok() {
            self.cols = cols;
            self.rows = rows;
        }
    }

    fn snapshot_vt(&self, max_rows: u32) -> VtSnapshot {
        let in_alt = self.is_alt_screen();
        let (vt_body, snapshot_rows, total_rows) = self
            .format_vt_slice(max_rows, true)
            .unwrap_or_else(|_| (Vec::new(), self.rows as u32, self.rows as u32));

        let mut combined = Vec::with_capacity(
            self.cached_primary_vt.as_ref().map_or(0, |b| b.len()) + vt_body.len() + 24,
        );
        if in_alt && let Some(ref primary) = self.cached_primary_vt {
            combined.extend_from_slice(primary);
        }
        combined.extend_from_slice(&vt_body);

        if let Some(style) = self.cursor_style {
            use std::io::Write;
            let _ = write!(combined, "\x1b[{style} q");
        }
        // libghostty-vt Formatter omits default DECTCEM (?25h), while xterm.js CoreService.reset()
        // preserves isCursorHidden if the previous wipe frame hid the cursor (?25l).
        let cursor_visible = !matches!(self.term.mode(Mode::CURSOR_VISIBLE), Ok(false));
        combined.extend_from_slice(if cursor_visible {
            b"\x1b[?25h"
        } else {
            b"\x1b[?25l"
        });
        // Defensively clear synchronized output mode on client attach/catch-up.
        combined.extend_from_slice(b"\x1b[?2026l");

        VtSnapshot {
            bytes: Bytes::from(combined),
            cols: self.cols,
            rows: self.rows,
            snapshot_rows,
            total_rows,
            truncated_history: total_rows > snapshot_rows,
            in_alt_screen: in_alt,
            applied_offset: 0,
        }
    }

    fn export_plain(&self, max_bytes: Option<usize>) -> VtPlainHistory {
        let active_plain = self.format_plain_slice();
        let text = if self.is_alt_screen()
            && let Some(ref primary) = self.cached_primary_plain
            && !primary.is_empty()
        {
            if active_plain.is_empty() {
                primary.clone()
            } else {
                format!("{primary}\n{active_plain}")
            }
        } else {
            active_plain
        };
        let total_lines = if text.is_empty() {
            0
        } else {
            text.lines().count() as u64
        };

        if let Some(limit) = max_bytes
            && text.len() > limit
        {
            let target_start = text.len().saturating_sub(limit);
            // Snap forward to UTF-8 boundary and next line start when available.
            let mut idx = target_start;
            while idx < text.len() && !text.is_char_boundary(idx) {
                idx += 1;
            }
            if let Some(nl) = text[idx..].find('\n') {
                idx += nl + 1;
            }
            return VtPlainHistory {
                content: text[idx..].to_owned(),
                total_lines,
                truncated: true,
            };
        }

        VtPlainHistory {
            content: text,
            total_lines,
            truncated: false,
        }
    }

    fn in_sync_output(&self) -> bool {
        matches!(self.term.mode(Mode::SYNC_OUTPUT), Ok(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapses_cursor_rewrites_and_clear_scrollback_cleanly() {
        let mut emu = GhosttyVtEmulator::new(80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        emu.feed(b"stale-before-clear\r\n\x1b[2J\x1b[3J\x1b[H");
        emu.feed(b"first\r\nsecond\r\n");
        emu.feed(b"\x1b[1A\x1b[0JUPDATED\r\n");

        let plain = emu.export_plain(None);
        assert!(!plain.content.contains("stale-before-clear"));
        assert!(!plain.content.contains("second"));
        assert!(plain.content.contains("first"));
        assert!(plain.content.contains("UPDATED"));

        let snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        let vt = String::from_utf8_lossy(&snap.bytes);
        assert!(vt.contains("UPDATED"));
        assert!(!vt.contains("stale-before-clear"));
        assert!(vt.ends_with("\x1b[?2026l"));
    }

    #[test]
    fn slices_scrollback_to_max_rows_while_plain_keeps_full_history() {
        let mut emu = GhosttyVtEmulator::new(80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        let mut payload = Vec::new();
        for i in 0..10_500u32 {
            use std::io::Write;
            writeln!(payload, "ROW-{i:05}\r").unwrap();
        }
        emu.feed(&payload);

        let snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        assert_eq!(snap.cols, 80);
        assert_eq!(snap.rows, 24);
        assert_eq!(snap.snapshot_rows, 1_000);
        assert!(snap.total_rows > 1_000);
        assert!(snap.truncated_history);
        let vt = String::from_utf8_lossy(&snap.bytes);
        assert!(!vt.contains("ROW-09000"));
        assert!(vt.contains("ROW-10499"));

        let plain = emu.export_plain(None);
        assert!(plain.total_lines >= 10_500);
        assert!(plain.content.contains("ROW-00000"));
        assert!(plain.content.contains("ROW-10499"));
        assert!(!plain.truncated);
    }

    #[test]
    fn caches_primary_before_alt_screen_even_across_split_escape_chunks() {
        let mut emu = GhosttyVtEmulator::new(80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        emu.feed(b"PRIMARY_HISTORY_ROW\r\n");
        // Split `\x1b[?1049h` right before final `'h'` across chunks!
        emu.feed(b"\x1b[?1049");
        emu.feed(b"h\x1b[?1006h\x1b[5 q\x1b[2;3HALT_VIEW");

        let snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        assert!(snap.in_alt_screen);
        assert_eq!(snap.cols, 80);
        assert_eq!(snap.rows, 24);
        let alt_plain = emu.export_plain(None);
        assert!(alt_plain.content.contains("PRIMARY_HISTORY_ROW"));
        assert!(alt_plain.content.contains("ALT_VIEW"));
        let vt = String::from_utf8_lossy(&snap.bytes);
        assert!(vt.contains("PRIMARY_HISTORY_ROW"));
        assert!(vt.contains("\x1b[?1049h"));
        assert!(vt.contains("\x1b[?1006h"));
        assert!(vt.contains("\x1b[5 q"));
        assert!(vt.contains("ALT_VIEW"));

        emu.feed(b"\x1b[?1049l");
        let after_exit = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        assert!(!after_exit.in_alt_screen);
        assert!(String::from_utf8_lossy(&after_exit.bytes).contains("PRIMARY_HISTORY_ROW"));
    }

    #[test]
    fn emits_terminal_query_replies_and_preserves_cjk_and_osc8() {
        let mut emu = GhosttyVtEmulator::new(80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        let res = emu.feed("\x1b[38;2;217;138;84m中文高亮\x1b[0m \x1b]8;;https://example.com\x1b\\docs\x1b]8;;\x1b\\\x1b[c\x1b[6n".as_bytes());
        assert!(
            res.pty_replies.iter().any(|r| r.starts_with(b"\x1b[?")),
            "expected DA1 reply in {:?}",
            res.pty_replies
        );
        assert!(
            res.pty_replies.iter().any(|r| r.ends_with(b"R")),
            "expected DSR 6n reply in {:?}",
            res.pty_replies
        );

        let snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        let vt = String::from_utf8_lossy(&snap.bytes);
        assert!(vt.contains("中文高亮"));
        assert!(vt.contains("https://example.com"));
    }

    #[test]
    fn clamps_snapshot_max_rows_within_inline_bounds() {
        assert_eq!(clamp_snapshot_max_rows(None), DEFAULT_SNAPSHOT_MAX_ROWS);
        assert_eq!(clamp_snapshot_max_rows(Some(0)), 1);
        assert_eq!(clamp_snapshot_max_rows(Some(3_000)), 3_000);
        assert_eq!(
            clamp_snapshot_max_rows(Some(50_000)),
            MAX_INLINE_SNAPSHOT_ROWS
        );
    }

    #[test]
    fn snapshot_explicitly_emits_dectcem_cursor_visibility() {
        let mut emu = GhosttyVtEmulator::new(80, 24, DEFAULT_VT_MAX_SCROLLBACK_BYTES).unwrap();
        emu.feed(b"hello\r\n");
        let vis_snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        let vis_vt = String::from_utf8_lossy(&vis_snap.bytes);
        assert!(vis_vt.contains("\x1b[?25h"));
        assert!(!vis_vt.contains("\x1b[?25l"));

        emu.feed(b"\x1b[?25l");
        let hidden_snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        let hidden_vt = String::from_utf8_lossy(&hidden_snap.bytes);
        assert!(hidden_vt.contains("\x1b[?25l"));
        assert!(!hidden_vt.contains("\x1b[?25h"));

        emu.feed(b"\x1b[?25h");
        let restored_snap = emu.snapshot_vt(DEFAULT_SNAPSHOT_MAX_ROWS);
        let restored_vt = String::from_utf8_lossy(&restored_snap.bytes);
        assert!(restored_vt.contains("\x1b[?25h"));
        assert!(!restored_vt.contains("\x1b[?25l"));
    }
}
