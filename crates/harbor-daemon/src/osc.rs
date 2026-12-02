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
}

/// Stateful bypass OSC scanner built on `vte::Parser` (L2 agent state detection).
///
/// Supports:
/// - `OSC 9 ; <msg>` (iTerm2 / generic terminal notification)
/// - `OSC 777 ; notify ; <title> ; <body>` (rxvt/foot/ghostty notification)
/// - `OSC 7501 ; state=<working|waiting_approval|idle|done> [; msg=<text>]` (Harbor status protocol)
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

        if *cmd == b"9" {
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
                    }
                }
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
    }
}
