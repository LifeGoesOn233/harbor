use harbor_protocol::AgentPreset;

/// Built-in TUI agent harness presets supported out of the box.
pub fn builtin_presets() -> Vec<AgentPreset> {
    vec![
        AgentPreset {
            id: "claude-code".into(),
            name: "Claude Code".into(),
            command: "claude".into(),
            args: vec![],
            resume_args: Some(vec!["--resume".into()]),
            description: "Anthropic Claude Code TUI CLI".into(),
        },
        AgentPreset {
            id: "codex".into(),
            name: "Codex CLI".into(),
            command: "codex".into(),
            args: vec![],
            resume_args: Some(vec!["resume".into()]),
            description: "OpenAI Codex TUI CLI".into(),
        },
        AgentPreset {
            id: "agy".into(),
            name: "Agy CLI".into(),
            command: "agy".into(),
            args: vec![],
            resume_args: None,
            description: "Antigravity TUI CLI".into(),
        },
        AgentPreset {
            id: "shell".into(),
            name: "Shell".into(),
            command: std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()),
            args: vec!["-l".into()],
            resume_args: None,
            description: "Interactive POSIX login shell".into(),
        },
    ]
}
