use clap::{Parser, Subcommand};
use harbor_protocol::{
    DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, HealthResponse, Project, RegisterProjectRequest,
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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let client = reqwest::Client::new();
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
                        let repo_list = if p.repos.is_empty() {
                            "plain-dir".to_string()
                        } else {
                            p.repos
                                .iter()
                                .map(|r| {
                                    let b = r.branch.as_deref().unwrap_or("detached");
                                    format!("{}[{}]", r.name, b)
                                })
                                .collect::<Vec<_>>()
                                .join(", ")
                        };
                        println!("{}  {}  ({})  {}", p.id, p.name, repo_list, p.root_path);
                    }
                }
            }
            ProjectAction::Add { path, name } => {
                let project: Project = client
                    .post(format!("{base}/api/projects"))
                    .json(&RegisterProjectRequest {
                        root_path: path,
                        name,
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
                        "Registered project '{}' ({}, {} repo(s))",
                        project.name,
                        project.id,
                        project.repos.len()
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
    }

    Ok(())
}
