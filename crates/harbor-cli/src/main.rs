use clap::{Parser, Subcommand};
use harbor_protocol::{
    AgentHookRequest, CreateSessionRequest, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT,
    HealthResponse, NodeRef, Project, RegisterProjectRequest, SessionState, SessionSummary,
};

#[derive(Debug, Parser)]
#[command(name = "harbor", about = "CLI control client for Harbor ADE")]
struct Cli {
    #[arg(
        long,
        env = "HARBOR_DAEMON_URL",
        default_value_t = format!("http://{}:{}", DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT)
    )]
    daemon_url: String,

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
        /// State: working | waiting_approval | idle | done
        state: String,
        #[arg(long, env = "HARBOR_SESSION_ID")]
        session: String,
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

#[derive(Debug, Subcommand)]
enum SessionAction {
    /// List live PTY sessions
    Ls {
        #[arg(long)]
        project: Option<String>,
    },
    /// Spawn a new TUI agent or shell session inside a project
    New {
        project_id: String,
        #[arg(long, default_value = "local")]
        node: String,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        endpoint: Option<String>,
        #[arg(long)]
        path: Option<String>,
        #[arg(long, default_value = "shell")]
        preset: String,
        #[arg(long)]
        cwd_rel: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Terminate a running session by ID
    Kill { id: String },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let mut default_headers = reqwest::header::HeaderMap::new();
    if let Ok(token) = std::env::var("HARBOR_AUTH_TOKEN") {
        let trimmed = token.trim();
        if !trimmed.is_empty()
            && let Ok(val) = reqwest::header::HeaderValue::from_str(&format!("Bearer {trimmed}"))
        {
            default_headers.insert(reqwest::header::AUTHORIZATION, val);
        }
    }
    let client = reqwest::Client::builder()
        .default_headers(default_headers)
        .build()?;
    let base = cli.daemon_url.trim_end_matches('/');

    match cli.command {
        Commands::Status => {
            let res: HealthResponse = client
                .get(format!("{base}/api/health"))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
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
                let projects: Vec<Project> = client
                    .get(format!("{base}/api/projects"))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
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
                        println!("{}  {}  ({} locations)  {}", p.id, p.name, p.locations.len(), loc);
                    }
                }
            }
            ProjectAction::Add { path, name } => {
                let project: Project = client
                    .post(format!("{base}/api/projects"))
                    .json(&RegisterProjectRequest {
                        name,
                        root_path: Some(path),
                        node: Some(NodeRef::Local),
                        forward_ssh_host: None,
                    })
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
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
                client
                    .delete(format!("{base}/api/projects/{id}"))
                    .send()
                    .await?
                    .error_for_status()?;
                println!("Removed project {id}");
            }
        },
        Commands::Sessions { action } => match action {
            SessionAction::Ls { project } => {
                let url = match project {
                    Some(pid) => format!("{base}/api/sessions?project_id={pid}"),
                    None => format!("{base}/api/sessions"),
                };
                let sessions: Vec<SessionSummary> = client
                    .get(url)
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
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
            SessionAction::New {
                project_id,
                node,
                host,
                endpoint,
                path,
                preset,
                cwd_rel,
                title,
            } => {
                let node_ref = match node.as_str() {
                    "ssh" => NodeRef::Ssh {
                        ssh_host: host.ok_or("--host is required when --node=ssh")?,
                    },
                    "node" | "remote_daemon" => NodeRef::RemoteDaemon {
                        endpoint: endpoint.ok_or("--endpoint is required when --node=remote_daemon")?,
                    },
                    _ => NodeRef::Local,
                };
                let session: SessionSummary = client
                    .post(format!("{base}/api/sessions"))
                    .json(&CreateSessionRequest {
                        project_id,
                        node: path.as_ref().map(|_| node_ref),
                        forward_ssh_host: None,
                        root_path: path,
                        preset_id: Some(preset),
                        command: None,
                        args: None,
                        cwd_rel,
                        title,
                        commands: Vec::new(),
                        forwards: Vec::new(),
                        cols: None,
                        rows: None,
                    })
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
                if cli.json {
                    println!("{}", serde_json::to_string_pretty(&session)?);
                } else {
                    println!(
                        "Started session '{}' ({}, cmd='{}')",
                        session.title, session.id, session.command
                    );
                }
            }
            SessionAction::Kill { id } => {
                client
                    .delete(format!("{base}/api/sessions/{id}"))
                    .send()
                    .await?
                    .error_for_status()?;
                println!("Terminated session {id}");
            }
        },
        Commands::Hook {
            state,
            session,
            message,
            title,
        } => {
            let parsed_state = match state.to_ascii_lowercase().as_str() {
                "working" => SessionState::Working,
                "waiting_approval" | "waiting-approval" | "approval" => {
                    SessionState::WaitingApproval
                }
                "idle" => SessionState::Idle,
                "done" | "completed" => SessionState::Done,
                other => {
                    return Err(format!(
                        "unsupported state '{other}' (expected working|waiting_approval|idle|done)"
                    )
                    .into());
                }
            };
            client
                .post(format!("{base}/api/hooks/agent"))
                .json(&AgentHookRequest {
                    generation: std::env::var("HARBOR_SESSION_ID")
                        .ok()
                        .filter(|id| id == &session)
                        .and_then(|_| std::env::var("HARBOR_GENERATION").ok()),
                    turn_id: None,
                    request_id: None,
                    result: None,
                    session_id: session,
                    state: parsed_state,
                    message,
                    title,
                })
                .send()
                .await?
                .error_for_status()?;
        }
    }

    Ok(())
}
