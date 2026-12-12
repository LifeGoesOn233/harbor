mod client;

use clap::{Parser, Subcommand};
use harbor_protocol::{
    AgentHookRequest, CreateSessionRequest, NodeRef, RegisterProjectRequest, TurnResult, TurnState,
};

use crate::client::HubClient;

#[derive(Debug, Parser)]
#[command(name = "harbor", version, about = "CLI control client for Harbor ADE")]
struct Cli {
    #[arg(long, env = "HARBOR_DAEMON_URL")]
    daemon_url: Option<String>,

    #[arg(long, global = true, help = "Output raw JSON")]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Check harbor-daemon health and runtime info
    Status,
    /// Manage registered Harbor projects
    Projects {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// Manage live TUI agent and shell sessions
    Sessions {
        #[command(subcommand)]
        action: SessionAction,
    },
    /// Report L1 lifecycle state hook for a managed Harbor session
    Hook {
        /// State: working | approval | needs_input | blocked | idle | ended (or done/waiting_approval)
        state: String,
        #[arg(long, env = "HARBOR_SESSION_ID")]
        session: String,
        #[arg(long, env = "HARBOR_GENERATION")]
        generation: String,
        #[arg(long)]
        turn_id: Option<String>,
        #[arg(long)]
        request_id: Option<String>,
        /// Optional outcome when ending a turn: finished | failed | interrupted
        #[arg(long)]
        result: Option<String>,
        #[arg(long)]
        agent_session_id: Option<String>,
        #[arg(long)]
        message: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum ProjectAction {
    /// List registered projects
    Ls,
    /// Register a local folder (single repo, multi-repo, or plain directory)
    Add {
        path: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Unregister a project by ID
    Rm { id: String },
}

#[derive(Debug, clap::Args)]
struct NewSessionArgs {
    project_id: String,
    #[arg(long)]
    node: Option<String>,
    #[arg(long)]
    host: Option<String>,
    #[arg(long)]
    endpoint: Option<String>,
    #[arg(long)]
    forward_ssh_host: Option<String>,
    #[arg(long)]
    path: Option<String>,
    #[arg(long, default_value = "shell")]
    preset: String,
    #[arg(long)]
    cwd_rel: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    parent_session: Option<String>,
    #[arg(long)]
    role: Option<String>,
}

#[derive(Debug, Subcommand)]
enum SessionAction {
    /// List live PTY sessions
    Ls {
        #[arg(long)]
        project: Option<String>,
    },
    /// Spawn a new TUI agent or shell session inside a project
    New(Box<NewSessionArgs>),
    /// Gracefully stop a running session (retains persisted record for restart)
    Stop { id: String },
    /// Restart (or --resume) an existing session
    Restart {
        id: String,
        #[arg(long)]
        resume: bool,
    },
    /// Send Bracketed Paste input into a running session
    Paste {
        id: String,
        text: String,
        #[arg(long, help = "Append Enter after pasting")]
        submit: bool,
    },
    /// Read recent read-only scrollback tail from a running session
    Tail {
        id: String,
        #[arg(long, default_value_t = 32_768)]
        max_bytes: usize,
        #[arg(long, help = "Return raw ANSI escape codes instead of plain text")]
        raw: bool,
    },
    /// Terminate and remove a session by ID
    Kill { id: String },
}

fn parse_turn_state(raw: &str) -> Result<TurnState, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "working" => Ok(TurnState::Working),
        "approval" | "waiting_approval" | "waiting-approval" => Ok(TurnState::Approval),
        "needs_input" | "needs-input" => Ok(TurnState::NeedsInput),
        "blocked" => Ok(TurnState::Blocked),
        "idle" => Ok(TurnState::Idle),
        "ended" | "done" | "completed" => Ok(TurnState::Ended),
        other => Err(format!(
            "unsupported state '{other}' (expected working|approval|needs_input|blocked|idle|ended)"
        )),
    }
}

fn parse_turn_result(raw: &str) -> Result<TurnResult, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "finished" => Ok(TurnResult::Finished),
        "failed" => Ok(TurnResult::Failed),
        "interrupted" => Ok(TurnResult::Interrupted),
        other => Err(format!(
            "unsupported result '{other}' (expected finished|failed|interrupted)"
        )),
    }
}

fn build_create_session_request(args: NewSessionArgs) -> Result<CreateSessionRequest, String> {
    let resolved_node = match args.node.as_deref().map(str::trim) {
        Some("ssh") => Some(NodeRef::Ssh {
            ssh_host: args
                .host
                .ok_or_else(|| "--host is required when --node=ssh".to_string())?,
        }),
        Some("node" | "remote_daemon") => Some(NodeRef::RemoteDaemon {
            endpoint: args
                .endpoint
                .ok_or_else(|| "--endpoint is required when --node=remote_daemon".to_string())?,
        }),
        Some("local") => Some(NodeRef::Local),
        None => {
            if args.host.is_some() {
                return Err("--node=ssh is required when specifying --host".to_string());
            }
            if args.endpoint.is_some() {
                return Err(
                    "--node=remote_daemon is required when specifying --endpoint".to_string(),
                );
            }
            args.path.as_ref().map(|_| NodeRef::Local)
        }
        Some(other) => {
            return Err(format!(
                "unsupported --node '{other}' (expected local|ssh|remote_daemon)"
            ));
        }
    };

    Ok(CreateSessionRequest {
        project_id: args.project_id,
        node: resolved_node,
        forward_ssh_host: args.forward_ssh_host,
        root_path: args.path,
        preset_id: Some(args.preset),
        command: None,
        args: None,
        cwd_rel: args.cwd_rel,
        title: args.title,
        commands: Vec::new(),
        forwards: Vec::new(),
        parent_session_id: args.parent_session,
        role: args.role,
        cols: None,
        rows: None,
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let token = std::env::var("HARBOR_AUTH_TOKEN").ok();
    let client = HubClient::discover(cli.daemon_url.as_deref(), token.as_deref())?;

    match cli.command {
        Commands::Status => {
            let res = client.health().await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                println!(
                    "harbor-daemon v{} (pid={}, uptime={}s, protocol=v{})",
                    res.version, res.pid, res.uptime_secs, res.protocol_version
                );
                println!("data_dir: {}", res.data_dir);
            }
        }
        Commands::Projects { action } => match action {
            ProjectAction::Ls => {
                let projects = client.list_projects().await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&projects)?);
                } else if projects.is_empty() {
                    println!("No projects registered. Run `harbor projects add <path>`.");
                } else {
                    for p in projects {
                        let loc = p
                            .locations
                            .first()
                            .map(|l| l.root_path.as_str())
                            .unwrap_or("abstract");
                        println!(
                            "{}  {}  ({} locations)  {}",
                            p.id,
                            p.name,
                            p.locations.len(),
                            loc
                        );
                    }
                }
            }
            ProjectAction::Add { path, name } => {
                let raw = std::path::Path::new(&path);
                let resolved_path = if raw.is_absolute() {
                    raw.to_path_buf()
                } else {
                    std::env::current_dir()?.join(raw)
                };
                let project = client
                    .register_project(&RegisterProjectRequest {
                        name,
                        root_path: Some(resolved_path.to_string_lossy().into_owned()),
                        node: Some(NodeRef::Local),
                        forward_ssh_host: None,
                    })
                    .await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&project)?);
                } else {
                    println!(
                        "Registered project '{}' ({}, {} location(s))",
                        project.name,
                        project.id,
                        project.locations.len()
                    );
                }
            }
            ProjectAction::Rm { id } => {
                client.delete_project(&id).await?;
                if cli.json {
                    println!("{}", serde_json::json!({"ok": true, "id": id}));
                } else {
                    println!("Removed project {id}");
                }
            }
        },
        Commands::Sessions { action } => match action {
            SessionAction::Ls { project } => {
                let sessions = client.list_sessions(project.as_deref()).await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&sessions)?);
                } else if sessions.is_empty() {
                    println!("No active sessions.");
                } else {
                    for s in sessions {
                        println!(
                            "{}  [{:?}/{:?}]  {}  ({})  cwd={}",
                            s.id, s.facts.process, s.facts.turn, s.title, s.command, s.cwd
                        );
                    }
                }
            }
            SessionAction::New(args) => {
                let req = build_create_session_request(*args)?;
                let session = client.create_session(&req).await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&session)?);
                } else {
                    println!(
                        "Started session '{}' ({}, cmd='{}')",
                        session.title, session.id, session.command
                    );
                }
            }
            SessionAction::Stop { id } => {
                let session = client.stop_session(&id).await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&session)?);
                } else {
                    println!(
                        "Stopped session {} ({:?})",
                        session.id, session.facts.process
                    );
                }
            }
            SessionAction::Restart { id, resume } => {
                let session = client.restart_session(&id, resume).await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&session)?);
                } else {
                    println!(
                        "Restarted session '{}' ({}, resume={})",
                        session.title, session.id, resume
                    );
                }
            }
            SessionAction::Paste { id, text, submit } => {
                client.paste_session(&id, &text, submit).await?;
                if cli.json {
                    println!(r#"{{"ok":true}}"#);
                } else {
                    println!("Sent paste to session {id} (submit={submit})");
                }
            }
            SessionAction::Tail { id, max_bytes, raw } => {
                let tail = client.tail_session(&id, max_bytes, !raw).await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&tail)?);
                } else {
                    print!("{}", tail.content);
                }
            }
            SessionAction::Kill { id } => {
                client.kill_session(&id).await?;
                if cli.json {
                    println!("{}", serde_json::json!({"ok": true, "id": id}));
                } else {
                    println!("Terminated session {id}");
                }
            }
        },
        Commands::Hook {
            state,
            session,
            generation,
            turn_id,
            request_id,
            result,
            agent_session_id,
            message,
            title,
        } => {
            if generation.trim().is_empty() {
                return Err("generation cannot be empty".into());
            }
            let parsed_state = parse_turn_state(&state)?;
            let parsed_result = result.as_deref().map(parse_turn_result).transpose()?;
            client
                .send_hook(&AgentHookRequest {
                    generation,
                    turn_id,
                    request_id,
                    result: parsed_result,
                    agent_session_id,
                    session_id: session,
                    state: parsed_state,
                    message,
                    title,
                })
                .await?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_new_preserves_ssh_and_remote_node_without_explicit_path() {
        let ssh_req = build_create_session_request(NewSessionArgs {
            project_id: "p1".into(),
            node: Some("ssh".into()),
            host: Some("gpu-box".into()),
            endpoint: None,
            forward_ssh_host: None,
            path: None,
            preset: "agy".into(),
            cwd_rel: None,
            title: None,
            parent_session: Some("parent-1".into()),
            role: Some("worker".into()),
        })
        .unwrap();
        assert_eq!(
            ssh_req.node,
            Some(NodeRef::Ssh {
                ssh_host: "gpu-box".into()
            })
        );
        assert_eq!(ssh_req.root_path, None);
        assert_eq!(ssh_req.parent_session_id.as_deref(), Some("parent-1"));
        assert_eq!(ssh_req.role.as_deref(), Some("worker"));

        let remote_req = build_create_session_request(NewSessionArgs {
            project_id: "p1".into(),
            node: Some("node".into()),
            host: None,
            endpoint: Some("http://10.0.0.2:4748".into()),
            forward_ssh_host: Some("bastion".into()),
            path: Some("/srv/work".into()),
            preset: "shell".into(),
            cwd_rel: None,
            title: None,
            parent_session: None,
            role: None,
        })
        .unwrap();
        assert_eq!(
            remote_req.node,
            Some(NodeRef::RemoteDaemon {
                endpoint: "http://10.0.0.2:4748".into()
            })
        );
        assert_eq!(remote_req.forward_ssh_host.as_deref(), Some("bastion"));

        let explicit_local = build_create_session_request(NewSessionArgs {
            project_id: "p1".into(),
            node: Some("local".into()),
            host: None,
            endpoint: None,
            forward_ssh_host: None,
            path: None,
            preset: "shell".into(),
            cwd_rel: None,
            title: None,
            parent_session: None,
            role: None,
        })
        .unwrap();
        assert_eq!(explicit_local.node, Some(NodeRef::Local));

        let omitted_node = build_create_session_request(NewSessionArgs {
            project_id: "p1".into(),
            node: None,
            host: None,
            endpoint: None,
            forward_ssh_host: None,
            path: None,
            preset: "shell".into(),
            cwd_rel: None,
            title: None,
            parent_session: None,
            role: None,
        })
        .unwrap();
        assert_eq!(omitted_node.node, None);
    }

    #[test]
    fn parses_cli_subcommands_and_strict_hook_states() {
        let parsed = Cli::try_parse_from([
            "harbor",
            "sessions",
            "tail",
            "sess-1",
            "--max-bytes",
            "4096",
            "--raw",
        ])
        .unwrap();
        assert!(matches!(
            parsed.command,
            Commands::Sessions {
                action: SessionAction::Tail {
                    max_bytes: 4096,
                    raw: true,
                    ..
                }
            }
        ));

        assert_eq!(
            parse_turn_state("needs_input").unwrap(),
            TurnState::NeedsInput
        );
        assert_eq!(parse_turn_state("blocked").unwrap(), TurnState::Blocked);
        assert_eq!(
            parse_turn_state("waiting_approval").unwrap(),
            TurnState::Approval
        );
        assert_eq!(parse_turn_state("done").unwrap(), TurnState::Ended);
        assert_eq!(
            parse_turn_result("interrupted").unwrap(),
            TurnResult::Interrupted
        );
    }
}
