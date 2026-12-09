use harbor_protocol::AgentPreset;

/// Built-in TUI agent harness presets supported out of the box.
pub fn builtin_presets() -> Vec<AgentPreset> {
    // Pass settings for this invocation only. A quiet PTY or terminal bell is not
    // a turn boundary; only Claude's top-level Stop hook knows the turn finished.
    // Never forward hook stdin (it can contain the last assistant message).
    let command = |state: &str| r#"curl -q --noproxy '*' --fail --silent --show-error --max-time 2 --output /dev/null -H 'Content-Type: application/json' ${HARBOR_AUTH_TOKEN:+-H "Authorization: Bearer $HARBOR_AUTH_TOKEN"} --data "{\"session_id\":\"$HARBOR_SESSION_ID\",\"generation\":\"$HARBOR_GENERATION\",\"state\":\"STATE\"}" "$HARBOR_HOOK_URL""#.replace("STATE", state);
    let settings = serde_json::json!({
        "hooks": {
            "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": command("working") }] }],
            "Stop": [{ "hooks": [{ "type": "command", "command": command("done") }] }]
        }
    });
    let claude_args = vec!["--settings".into(), settings.to_string()];
    let mut claude_resume_args = claude_args.clone();
    claude_resume_args.push("--resume".into());
    vec![
        AgentPreset {
            id: "claude-code".into(),
            name: "Claude Code".into(),
            command: "claude".into(),
            args: claude_args,
            resume_args: Some(claude_resume_args),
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
