use harbor_protocol::SessionState;
use vte::{Parser, Perform};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscSignal {
    Blocked,
    NeedsInput,
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscEvent {
    Signal(OscSignal),
    State {
        state: SessionState,
        message: Option<String>,
    },
    Notify {
        title: Option<String>,
        body: String,
        inferred_state: Option<SessionState>,
    },
    Title {
        title: String,
        explicit: bool,
    },
    AltScreen(bool),
}

/// Stateful bypass OSC scanner built on `vte::Parser` (L2 agent state detection).
///
/// Supports:
/// - `OSC 0 / 2 ; <title>` (standard xterm window/icon title emitted by TUI agents)
/// - `OSC 9 ; <msg>` (iTerm2 / generic terminal notification)
/// - `OSC 777 ; notify ; <title> ; <body>` (rxvt/foot/ghostty notification)
/// - `OSC 7501 ; state=<state> [; msg=<text>] [; title=<text>]` (Harbor status)
/// - `OSC 7501 ; state=<state> [:kind=<kind>]:app=<app>[:msg=<opaque>]` (native status)
pub struct OscScanner {
    parser: Parser,
    performer: OscPerformer,
}

impl Default for OscScanner {
    fn default() -> Self {
        Self::new()
    }
}

impl OscScanner {
    pub fn new() -> Self {
        Self {
            parser: Parser::new(),
            performer: OscPerformer::default(),
        }
    }

    pub fn advance(&mut self, bytes: &[u8]) -> Vec<OscEvent> {
        self.parser.advance(&mut self.performer, bytes);
        std::mem::take(&mut self.performer.events)
    }
}

#[derive(Default)]
struct OscPerformer {
    events: Vec<OscEvent>,
}

impl Perform for OscPerformer {
    fn csi_dispatch(
        &mut self,
        params: &vte::Params,
        intermediates: &[u8],
        ignore: bool,
        action: char,
    ) {
        if !ignore && intermediates == b"?" && matches!(action, 'h' | 'l') {
            let enter = action == 'h';
            for sub in params.iter() {
                if let Some(&mode) = sub.first()
                    && matches!(mode, 47 | 1047 | 1049)
                {
                    self.events.push(OscEvent::AltScreen(enter));
                }
            }
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], _bell_terminated: bool) {
        let Some(cmd) = params.first() else {
            return;
        };

        if *cmd == b"0" || *cmd == b"2" {
            let raw = params
                .get(1..)
                .map(|rest| {
                    rest.iter()
                        .map(|p| String::from_utf8_lossy(p).into_owned())
                        .collect::<Vec<_>>()
                        .join(";")
                })
                .unwrap_or_default();
            if let Some(title) = sanitize_osc_title(&raw) {
                self.events.push(OscEvent::Title {
                    title,
                    explicit: false,
                });
            }
        } else if *cmd == b"9" {
            // OSC 9;4;... is ConEmu/Windows Terminal progress reporting, skip progress frames
            if params.get(1) == Some(&b"4".as_slice()) {
                return;
            }
            let msg = params
                .get(1..)
                .map(|rest| {
                    rest.iter()
                        .map(|p| String::from_utf8_lossy(p).into_owned())
                        .collect::<Vec<_>>()
                        .join(";")
                })
                .unwrap_or_default()
                .trim()
                .to_string();
            if !msg.is_empty() {
                self.events.push(OscEvent::Notify {
                    title: None,
                    body: msg,
                    inferred_state: None,
                });
            }
        } else if *cmd == b"777" {
            if params.get(1) == Some(&b"notify".as_slice()) {
                let title = params
                    .get(2)
                    .map(|p| String::from_utf8_lossy(p).trim().to_string())
                    .filter(|s| !s.is_empty());
                let body = params
                    .get(3..)
                    .map(|rest| {
                        rest.iter()
                            .map(|p| String::from_utf8_lossy(p).into_owned())
                            .collect::<Vec<_>>()
                            .join(";")
                    })
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                if title.is_some() || !body.is_empty() {
                    self.events.push(OscEvent::Notify {
                        title,
                        body,
                        inferred_state: None,
                    });
                }
            }
        } else if *cmd == b"7501" {
            // vte splits OSC parameters on ';', not ':'. Only switch dialects
            // on a native state header, never on punctuation in a Harbor title/msg.
            if let Some(header) = params.get(1).and_then(|p| p.strip_prefix(b"state="))
                && header.contains(&b':')
            {
                let mut fields = header.split(|&b| b == b':');
                let raw = fields.next().unwrap_or_default();
                // Native msg is opaque (it can contain the encoded model reply).
                // Do not interpret its suffix, or any extra semicolon params.
                let kind = fields
                    .take_while(|f| !f.starts_with(b"msg=") && !f.starts_with(b"message="))
                    .find_map(|f| f.strip_prefix(b"kind="));
                if let Some(event) = status_event(raw, kind, None) {
                    self.events.push(event);
                }
                return;
            }
            let mut state = None;
            let mut kind = None;
            let mut message: Option<String> = None;
            let mut title: Option<String> = None;

            for param in params.iter().skip(1) {
                let item = String::from_utf8_lossy(param);
                if let Some((k, v)) = item.split_once('=') {
                    let key = k.trim();
                    let val = v.trim();
                    if key.eq_ignore_ascii_case("state") {
                        state = Some(val.to_ascii_lowercase());
                    } else if key.eq_ignore_ascii_case("kind") {
                        kind = Some(val.to_ascii_lowercase());
                    } else if (key.eq_ignore_ascii_case("msg")
                        || key.eq_ignore_ascii_case("message"))
                        && !val.is_empty()
                    {
                        message = Some(val.to_string());
                    } else if key.eq_ignore_ascii_case("title")
                        && let Some(clean) = sanitize_explicit_title(val)
                    {
                        title = Some(clean);
                    }
                }
            }

            if let Some(clean_title) = title {
                self.events.push(OscEvent::Title {
                    title: clean_title,
                    explicit: true,
                });
            }
            if let Some(event) = state.and_then(|raw| {
                status_event(raw.as_bytes(), kind.as_ref().map(String::as_bytes), message)
            }) {
                self.events.push(event);
            }
        }
    }
}

fn status_event(raw: &[u8], kind: Option<&[u8]>, message: Option<String>) -> Option<OscEvent> {
    let state = match raw {
        b"working" => SessionState::Working,
        b"waiting_approval" | b"waiting-approval" | b"approval" => SessionState::WaitingApproval,
        b"idle" => SessionState::Idle,
        b"done" | b"completed" => SessionState::Done,
        b"blocked" => match kind {
            Some(b"approval") => SessionState::WaitingApproval,
            Some(b"question") => return Some(OscEvent::Signal(OscSignal::NeedsInput)),
            _ => return Some(OscEvent::Signal(OscSignal::Blocked)),
        },
        b"clear" => return Some(OscEvent::Signal(OscSignal::Clear)),
        _ => return None,
    };
    Some(OscEvent::State { state, message })
}

fn truncate_title(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected.trim_end())
    } else {
        collected
    }
}

fn sanitize_explicit_title(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if cleaned.is_empty() {
        return None;
    }
    Some(truncate_title(&cleaned, 64))
}

fn sanitize_osc_title(raw: &str) -> Option<String> {
    let stripped: String = raw.chars().filter(|c| !c.is_control()).collect();
    let mut s = stripped.trim();

    // Strip leading transient TUI spinner / Braille characters (e.g., "⠋ Task", "✳ Claude Code")
    while let Some(first) = s.chars().next() {
        let is_spinner = ('\u{2800}'..='\u{28FF}').contains(&first)
            || matches!(
                first,
                '✳' | '✻' | '⠂' | '⠄' | '·' | '•' | '◐' | '◓' | '◑' | '◒'
            );
        if is_spinner {
            s = s[first.len_utf8()..].trim_start();
        } else {
            break;
        }
    }

    if s.is_empty() {
        return None;
    }

    // Ignore noisy bash/zsh default prompt titles such as "user@host:~/dir" or bare "/home/..."
    if looks_like_shell_prompt_title(s) {
        return None;
    }

    Some(truncate_title(s, 64))
}

fn looks_like_shell_prompt_title(s: &str) -> bool {
    if s.starts_with('/') || s.starts_with("~/") || s == "~" {
        return true;
    }
    if let Some((left, right)) = s.split_once(':') {
        let right = right.trim_start();
        if left.contains('@')
            && !left.contains(' ')
            && (right.starts_with('/') || right.starts_with('~'))
        {
            return true;
        }
    }
    false
}

/// Stateful plain-text extractor that strips ANSI CSI/OSC/ESC sequences across arbitrary chunk
/// boundaries and appends readable UTF-8 bytes (`print` chars + `\n`, `\r`, `\t`).
pub struct PlainTextExtractor {
    parser: Parser,
}

impl Default for PlainTextExtractor {
    fn default() -> Self {
        Self::new()
    }
}

impl PlainTextExtractor {
    pub fn new() -> Self {
        Self {
            parser: Parser::new(),
        }
    }

    pub fn advance_into(&mut self, bytes: &[u8], out: &mut Vec<u8>) {
        struct BytePerformer<'a>(&'a mut Vec<u8>);

        impl Perform for BytePerformer<'_> {
            fn print(&mut self, c: char) {
                let mut buf = [0u8; 4];
                self.0.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }

            fn execute(&mut self, byte: u8) {
                if matches!(byte, b'\n' | b'\r' | b'\t') {
                    self.0.push(byte);
                }
            }
        }

        let mut performer = BytePerformer(out);
        self.parser.advance(&mut performer, bytes);
    }
}

/// Strips ANSI CSI/OSC/ESC control sequences while keeping readable UTF-8 text and line breaks.
#[cfg(test)]
pub fn strip_ansi_escape_sequences(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    PlainTextExtractor::new().advance_into(bytes, &mut out);
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_turn_signals_survive_arbitrary_chunks_and_omit_reply_content() {
        let mut scanner = OscScanner::new();
        let stream = b"\x1b]7501;state=idle:app=codex\x07\x1b]7501;state=working:app=codex\x1b\\\x1b]7501;state=done:extra=x:app=antigravity:msg=c2VjcmV0%3A%3B:state=working;title=private;msg=private\x07\x1b]7501;state=clear\x07";
        let events: Vec<_> = stream
            .chunks(1)
            .flat_map(|part| scanner.advance(part))
            .collect();
        assert_eq!(
            events,
            vec![
                OscEvent::State {
                    state: SessionState::Idle,
                    message: None
                },
                OscEvent::State {
                    state: SessionState::Working,
                    message: None
                },
                OscEvent::State {
                    state: SessionState::Done,
                    message: None
                },
                OscEvent::Signal(OscSignal::Clear),
            ]
        );
    }

    #[test]
    fn native_blocked_kinds_require_explicit_fields() {
        let mut scanner = OscScanner::new();
        for (fields, event) in [
            (
                "kind=auth:app=antigravity",
                OscEvent::Signal(OscSignal::Blocked),
            ),
            ("app=antigravity", OscEvent::Signal(OscSignal::Blocked)),
            (
                "kind=other:msg=approval",
                OscEvent::Signal(OscSignal::Blocked),
            ),
            (
                "msg=opaque:kind=approval",
                OscEvent::Signal(OscSignal::Blocked),
            ),
            (
                "ignored=x:kind=question",
                OscEvent::Signal(OscSignal::NeedsInput),
            ),
            (
                "kind=approval:msg=opaque",
                OscEvent::State {
                    state: SessionState::WaitingApproval,
                    message: None,
                },
            ),
        ] {
            assert_eq!(
                scanner.advance(format!("\x1b]7501;state=blocked:{fields}\x07").as_bytes()),
                vec![event]
            );
        }
    }

    #[test]
    fn ignores_probes_unknown_states_and_progress_but_preserves_harbor_fields() {
        let mut scanner = OscScanner::new();
        assert!(scanner.advance(b"\x1b]7501;?\x07\x1b]7501;state=unknown:app=codex:msg=done\x07\x1b]9;4;1;50\x07").is_empty());
        assert_eq!(
            scanner.advance(b"\x1b]7501;state=completed;title=a:b;msg=key:state=idle\x07"),
            vec![
                OscEvent::Title {
                    title: "a:b".into(),
                    explicit: true
                },
                OscEvent::State {
                    state: SessionState::Done,
                    message: Some("key:state=idle".into())
                },
            ]
        );
    }

    #[test]
    fn parses_osc_9_777_and_7501_across_chunks() {
        let mut scanner = OscScanner::new();

        // Split OSC 7501 across two reads
        assert!(scanner.advance(b"\x1b]7501;state=waiting_").is_empty());
        let events = scanner.advance(b"approval;msg=Run tests?\x07");
        assert_eq!(
            events,
            vec![OscEvent::State {
                state: SessionState::WaitingApproval,
                message: Some("Run tests?".into()),
            }]
        );

        let events =
            scanner.advance(b"\x1b]9;Waiting for permission to write;input incomplete\x07");
        assert_eq!(
            events,
            vec![OscEvent::Notify {
                title: None,
                body: "Waiting for permission to write;input incomplete".into(),
                inferred_state: None,
            }]
        );

        let events = scanner.advance(b"\x1b]777;notify;Claude Code;Task completed\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::Notify {
                title: Some("Claude Code".into()),
                body: "Task completed".into(),
                inferred_state: None,
            }]
        );

        let events = scanner.advance(b"\x1b]2;\xE2\xA0\x8B Agy \xC2\xB7 Fix Velocity\x07");
        assert_eq!(
            events,
            vec![OscEvent::Title {
                title: "Agy · Fix Velocity".into(),
                explicit: false,
            }]
        );

        // Default shell prompt user@host:~/dir (or with space after colon) should be ignored
        assert!(
            scanner
                .advance(b"\x1b]0;zhaoth@DF1339A:~/ws/harbor\x07")
                .is_empty()
        );
        assert!(
            scanner
                .advance(b"\x1b]0;harbor@046e: ~/workspace\x07")
                .is_empty()
        );

        let events = scanner.advance(b"\x1b]7501;state=working;title=Codex Review\x07");
        assert_eq!(
            events,
            vec![
                OscEvent::Title {
                    title: "Codex Review".into(),
                    explicit: true,
                },
                OscEvent::State {
                    state: SessionState::Working,
                    message: None,
                }
            ]
        );
    }

    #[test]
    fn vte_csi_detects_alt_screen_across_arbitrary_byte_splits_and_strips_ansi() {
        let mut scanner = OscScanner::new();
        let mut collected = Vec::new();
        for &b in b"hello \x1b[?2004;1049hscreen\x1b[?1049lbye" {
            collected.extend(scanner.advance(&[b]));
        }
        assert_eq!(
            collected,
            vec![OscEvent::AltScreen(true), OscEvent::AltScreen(false)]
        );

        let stripped = strip_ansi_escape_sequences(
            b"\x1b[32mgreen\x1b[0m\r\n\x1b]0;title\x07\x1b[?2026$pline2",
        );
        assert_eq!(stripped, "green\r\nline2");
    }
}
