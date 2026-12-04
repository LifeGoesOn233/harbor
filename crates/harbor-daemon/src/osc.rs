use harbor_protocol::SessionState;
use vte::{Parser, Perform};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscEvent {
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
}

/// Stateful bypass OSC scanner built on `vte::Parser` (L2 agent state detection).
///
/// Supports:
/// - `OSC 0 / 2 ; <title>` (standard xterm window/icon title emitted by TUI agents)
/// - `OSC 9 ; <msg>` (iTerm2 / generic terminal notification)
/// - `OSC 777 ; notify ; <title> ; <body>` (rxvt/foot/ghostty notification)
/// - `OSC 7501 ; state=<working|waiting_approval|idle|done> [; msg=<text>] [; title=<text>]` (Harbor status protocol)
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
                let inferred_state = infer_state_from_text(&msg);
                self.events.push(OscEvent::Notify {
                    title: None,
                    body: msg,
                    inferred_state,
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
                let combined = match (&title, body.is_empty()) {
                    (Some(t), false) => format!("{t} {body}"),
                    (Some(t), true) => t.clone(),
                    (None, _) => body.clone(),
                };
                if !combined.is_empty() {
                    let inferred_state = infer_state_from_text(&combined);
                    self.events.push(OscEvent::Notify {
                        title,
                        body,
                        inferred_state,
                    });
                }
            }
        } else if *cmd == b"7501" {
            let mut state: Option<SessionState> = None;
            let mut message: Option<String> = None;
            let mut title: Option<String> = None;

            for param in params.iter().skip(1) {
                let item = String::from_utf8_lossy(param);
                if let Some((k, v)) = item.split_once('=') {
                    let key = k.trim();
                    let val = v.trim();
                    if key.eq_ignore_ascii_case("state") {
                        state = parse_session_state(val);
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
            if let Some(state) = state {
                self.events.push(OscEvent::State { state, message });
            }
        }
    }
}

fn parse_session_state(raw: &str) -> Option<SessionState> {
    match raw.to_ascii_lowercase().as_str() {
        "working" => Some(SessionState::Working),
        "waiting_approval" | "waiting-approval" | "approval" => Some(SessionState::WaitingApproval),
        "idle" => Some(SessionState::Idle),
        "done" | "completed" => Some(SessionState::Done),
        _ => None,
    }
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
            || matches!(first, '✳' | '✻' | '⠂' | '⠄' | '·' | '•' | '◐' | '◓' | '◑' | '◒');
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

fn infer_state_from_text(text: &str) -> Option<SessionState> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("approval")
        || lower.contains("permission")
        || lower.contains("confirm")
        || lower.contains("waiting")
        || lower.contains("input")
    {
        return Some(SessionState::WaitingApproval);
    }
    if lower.contains("done") || lower.contains("finished") || lower.contains("complete") {
        return Some(SessionState::Done);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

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

        let events = scanner.advance(b"\x1b]9;Waiting for permission to write\x07");
        assert_eq!(
            events,
            vec![OscEvent::Notify {
                title: None,
                body: "Waiting for permission to write".into(),
                inferred_state: Some(SessionState::WaitingApproval),
            }]
        );

        let events = scanner.advance(b"\x1b]777;notify;Claude Code;Task completed\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::Notify {
                title: Some("Claude Code".into()),
                body: "Task completed".into(),
                inferred_state: Some(SessionState::Done),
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
        assert!(scanner.advance(b"\x1b]0;zhaoth@DF1339A:~/ws/harbor\x07").is_empty());
        assert!(scanner.advance(b"\x1b]0;harbor@046e: ~/workspace\x07").is_empty());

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
}
