use harbor_protocol::{AgentPreset, SessionWorkload, TurnSource};

/// Unified runtime descriptor for a built-in Harbor CLI agent or shell preset.
#[derive(Debug, Clone)]
pub struct AgentAdapter {
    pub id: &'static str,
    pub name: &'static str,
    pub command: String,
    pub args: Vec<String>,
    pub resume_args: Option<Vec<String>>,
    pub description: &'static str,
    pub workload: SessionWorkload,
    pub extra_env: Vec<(&'static str, &'static str)>,
    pub primary_turn_source: TurnSource,
}

impl AgentAdapter {
    pub fn to_preset(&self) -> AgentPreset {
        AgentPreset {
            id: self.id.to_string(),
            name: self.name.to_string(),
            command: self.command.clone(),
            args: self.args.clone(),
            resume_args: self.resume_args.clone(),
            description: self.description.to_string(),
        }
    }
}

/// Returns built-in Harbor TUI agent & interactive shell adapters in UI display order.
pub fn builtin_adapters() -> Vec<AgentAdapter> {
    // Pass settings for this invocation only. A quiet PTY or terminal bell is not
    // a turn boundary; only Claude's top-level Stop hook knows the turn finished.
    // Never forward hook stdin (it can contain the last assistant message).
    let hook_cmd = |state: &str| {
        r#"curl -q --noproxy '*' --fail --silent --show-error --max-time 2 --output /dev/null -H 'Content-Type: application/json' ${HARBOR_AUTH_TOKEN:+-H "Authorization: Bearer $HARBOR_AUTH_TOKEN"} --data "{\"session_id\":\"$HARBOR_SESSION_ID\",\"generation\":\"$HARBOR_GENERATION\",\"state\":\"STATE\"}" "$HARBOR_HOOK_URL""#
            .replace("STATE", state)
    };
    let claude_settings = serde_json::json!({
        "hooks": {
            "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": hook_cmd("working") }] }],
            "Stop": [{ "hooks": [{ "type": "command", "command": hook_cmd("ended") }] }]
        }
    });
    let claude_args = vec!["--settings".into(), claude_settings.to_string()];
    let mut claude_resume_args = claude_args.clone();
    claude_resume_args.push("--resume".into());

    vec![
        AgentAdapter {
            id: "claude-code",
            name: "Claude Code",
            command: "claude".into(),
            args: claude_args,
            resume_args: Some(claude_resume_args),
            description: "Anthropic Claude Code TUI CLI",
            workload: SessionWorkload::AgentCli,
            extra_env: Vec::new(),
            primary_turn_source: TurnSource::Hook,
        },
        AgentAdapter {
            id: "codex",
            name: "Codex CLI",
            command: "codex".into(),
            args: Vec::new(),
            resume_args: Some(vec!["resume".into()]),
            description: "OpenAI Codex TUI CLI",
            workload: SessionWorkload::AgentCli,
            extra_env: Vec::new(),
            primary_turn_source: TurnSource::Osc7501,
        },
        AgentAdapter {
            id: "agy",
            name: "Agy CLI",
            command: "agy".into(),
            args: Vec::new(),
            resume_args: None,
            description: "Antigravity TUI CLI",
            workload: SessionWorkload::AgentCli,
            extra_env: vec![("AGY_CLI_OSC7501", "on")],
            primary_turn_source: TurnSource::Osc7501,
        },
        AgentAdapter {
            id: "shell",
            name: "Shell",
            command: std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()),
            args: vec!["-l".into()],
            resume_args: None,
            description: "Interactive POSIX login shell",
            workload: SessionWorkload::Shell,
            extra_env: Vec::new(),
            primary_turn_source: TurnSource::None,
        },
    ]
}

pub fn find_adapter(preset_id: &str) -> Option<AgentAdapter> {
    builtin_adapters().into_iter().find(|a| a.id == preset_id)
}

pub fn primary_turn_source_for_preset(preset_id: Option<&str>) -> TurnSource {
    preset_id
        .and_then(find_adapter)
        .map(|a| a.primary_turn_source)
        .unwrap_or(TurnSource::None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_adapters_cover_agents_and_shell_consistently() {
        let adapters = builtin_adapters();
        assert_eq!(adapters.len(), 4);

        let claude = find_adapter("claude-code").unwrap();
        assert_eq!(claude.workload, SessionWorkload::AgentCli);
        assert_eq!(claude.primary_turn_source, TurnSource::Hook);
        let settings_idx = claude.args.iter().position(|a| a == "--settings").unwrap();
        let settings: serde_json::Value =
            serde_json::from_str(&claude.args[settings_idx + 1]).unwrap();
        let stop_cmd = settings["hooks"]["Stop"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert!(stop_cmd.contains(r#"\"generation\":\"$HARBOR_GENERATION\""#));
        assert!(stop_cmd.contains(r#"\"state\":\"ended\""#));
        assert!(
            claude
                .resume_args
                .as_ref()
                .unwrap()
                .ends_with(&["--resume".into()])
        );

        let agy = find_adapter("agy").unwrap();
        assert_eq!(agy.workload, SessionWorkload::AgentCli);
        assert_eq!(agy.primary_turn_source, TurnSource::Osc7501);
        assert!(agy.extra_env.contains(&("AGY_CLI_OSC7501", "on")));

        let codex = find_adapter("codex").unwrap();
        assert_eq!(codex.primary_turn_source, TurnSource::Osc7501);
        assert_eq!(codex.resume_args.as_deref(), Some(&["resume".into()][..]));

        let shell = find_adapter("shell").unwrap();
        assert_eq!(shell.workload, SessionWorkload::Shell);
        assert_eq!(shell.primary_turn_source, TurnSource::None);

        assert_eq!(
            primary_turn_source_for_preset(Some("claude-code")),
            TurnSource::Hook
        );
        assert_eq!(
            primary_turn_source_for_preset(Some("codex")),
            TurnSource::Osc7501
        );
        assert_eq!(
            primary_turn_source_for_preset(Some("agy")),
            TurnSource::Osc7501
        );
        assert_eq!(
            primary_turn_source_for_preset(Some("shell")),
            TurnSource::None
        );
        assert_eq!(primary_turn_source_for_preset(None), TurnSource::None);
    }
}
