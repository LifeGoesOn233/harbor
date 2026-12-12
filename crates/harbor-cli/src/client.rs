use std::path::Path;
use std::time::Duration;

use harbor_protocol::{
    AgentHookRequest, ApiError, CreateSessionRequest, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT,
    HealthResponse, PasteSessionRequest, Project, RegisterProjectRequest, RestartSessionRequest,
    SessionSummary, SessionTailResponse,
};
use reqwest::Response;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde::Deserialize;
use serde::de::DeserializeOwned;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
struct DiscoveredManifest {
    #[serde(default)]
    host: Option<String>,
    port: u16,
}

fn format_host_for_url(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{trimmed}]")
    } else {
        trimmed.to_string()
    }
}

/// Resolves the target Hub base URL with priority:
/// explicit `--daemon-url` / `HARBOR_DAEMON_URL` -> `<data_dir>/daemon.json` -> default loopback.
pub fn resolve_daemon_url(explicit: Option<&str>, data_dir: &Path) -> String {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return raw.trim_end_matches('/').to_string();
    }

    let manifest_path = data_dir.join("daemon.json");
    if let Ok(raw) = std::fs::read_to_string(&manifest_path)
        && let Ok(parsed) = serde_json::from_str::<DiscoveredManifest>(&raw)
        && parsed.port > 0
    {
        let host = parsed
            .host
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty() && *h != "0.0.0.0" && *h != "::")
            .unwrap_or("127.0.0.1");
        return format!("http://{}:{}", format_host_for_url(host), parsed.port);
    }

    format!("http://{DEFAULT_DAEMON_HOST}:{DEFAULT_DAEMON_PORT}")
}

#[derive(Clone)]
pub struct HubClient {
    http: reqwest::Client,
    base_url: String,
}

impl HubClient {
    pub fn discover(explicit_url: Option<&str>, auth_token: Option<&str>) -> Result<Self, String> {
        let data_dir = harbor_core::config::resolve_data_dir();
        let base_url = resolve_daemon_url(explicit_url, &data_dir);
        Self::with_base(base_url, auth_token)
    }

    pub fn with_base(
        base_url: impl Into<String>,
        auth_token: Option<&str>,
    ) -> Result<Self, String> {
        let mut default_headers = HeaderMap::new();
        if let Some(tok) = auth_token.map(str::trim).filter(|s| !s.is_empty()) {
            let val = HeaderValue::from_str(&format!("Bearer {tok}"))
                .map_err(|e| format!("Invalid auth token header: {e}"))?;
            default_headers.insert(AUTHORIZATION, val);
        }
        let http = reqwest::Client::builder()
            .default_headers(default_headers)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
        Ok(Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
        })
    }

    #[cfg(test)]
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    async fn check_status(res: Response) -> Result<Response, String> {
        let status = res.status();
        if status.is_success() {
            return Ok(res);
        }
        let text = res.text().await.unwrap_or_default();
        if let Ok(api_err) = serde_json::from_str::<ApiError>(&text) {
            return Err(format!(
                "HTTP {} ({}): {}",
                status.as_u16(),
                api_err.code,
                api_err.message
            ));
        }
        let detail = text.trim();
        if detail.is_empty() {
            Err(format!("HTTP {}", status.as_u16()))
        } else {
            Err(format!("HTTP {}: {detail}", status.as_u16()))
        }
    }

    async fn decode_json<T: DeserializeOwned>(res: Response) -> Result<T, String> {
        let ok = Self::check_status(res).await?;
        ok.json::<T>()
            .await
            .map_err(|e| format!("Failed to decode Hub response: {e}"))
    }

    pub async fn health(&self) -> Result<HealthResponse, String> {
        let res = self
            .http
            .get(format!("{}/api/health", self.base_url))
            .send()
            .await
            .map_err(|e| format!("Request to {} failed: {e}", self.base_url))?;
        Self::decode_json(res).await
    }

    pub async fn list_projects(&self) -> Result<Vec<Project>, String> {
        let res = self
            .http
            .get(format!("{}/api/projects", self.base_url))
            .send()
            .await
            .map_err(|e| format!("Failed listing projects: {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn register_project(&self, req: &RegisterProjectRequest) -> Result<Project, String> {
        let res = self
            .http
            .post(format!("{}/api/projects", self.base_url))
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Failed registering project: {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn delete_project(&self, id: &str) -> Result<(), String> {
        let res = self
            .http
            .delete(format!("{}/api/projects/{id}", self.base_url))
            .send()
            .await
            .map_err(|e| format!("Failed deleting project '{id}': {e}"))?;
        Self::check_status(res).await?;
        Ok(())
    }

    pub async fn list_sessions(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<SessionSummary>, String> {
        let mut req = self.http.get(format!("{}/api/sessions", self.base_url));
        if let Some(pid) = project_id {
            req = req.query(&[("project_id", pid)]);
        }
        let res = req
            .send()
            .await
            .map_err(|e| format!("Failed listing sessions: {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn create_session(
        &self,
        req: &CreateSessionRequest,
    ) -> Result<SessionSummary, String> {
        let res = self
            .http
            .post(format!("{}/api/sessions", self.base_url))
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Failed creating session: {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn stop_session(&self, id: &str) -> Result<SessionSummary, String> {
        let res = self
            .http
            .post(format!("{}/api/sessions/{id}/stop", self.base_url))
            .send()
            .await
            .map_err(|e| format!("Failed stopping session '{id}': {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn restart_session(&self, id: &str, resume: bool) -> Result<SessionSummary, String> {
        let res = self
            .http
            .post(format!("{}/api/sessions/{id}/restart", self.base_url))
            .json(&RestartSessionRequest { resume })
            .send()
            .await
            .map_err(|e| format!("Failed restarting session '{id}': {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn kill_session(&self, id: &str) -> Result<(), String> {
        let res = self
            .http
            .delete(format!("{}/api/sessions/{id}", self.base_url))
            .send()
            .await
            .map_err(|e| format!("Failed killing session '{id}': {e}"))?;
        Self::check_status(res).await?;
        Ok(())
    }

    pub async fn paste_session(&self, id: &str, text: &str, submit: bool) -> Result<(), String> {
        let res = self
            .http
            .post(format!("{}/api/sessions/{id}/paste", self.base_url))
            .json(&PasteSessionRequest {
                text: text.to_string(),
                submit,
            })
            .send()
            .await
            .map_err(|e| format!("Failed pasting to session '{id}': {e}"))?;
        Self::check_status(res).await?;
        Ok(())
    }

    pub async fn tail_session(
        &self,
        id: &str,
        max_bytes: usize,
        strip_ansi: bool,
    ) -> Result<SessionTailResponse, String> {
        let max_s = max_bytes.to_string();
        let strip_s = strip_ansi.to_string();
        let res = self
            .http
            .get(format!("{}/api/sessions/{id}/tail", self.base_url))
            .query(&[
                ("max_bytes", max_s.as_str()),
                ("strip_ansi", strip_s.as_str()),
            ])
            .send()
            .await
            .map_err(|e| format!("Failed reading tail of session '{id}': {e}"))?;
        Self::decode_json(res).await
    }

    pub async fn send_hook(&self, req: &AgentHookRequest) -> Result<(), String> {
        let res = self
            .http
            .post(format!("{}/api/hooks/agent", self.base_url))
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Failed delivering hook: {e}"))?;
        Self::check_status(res).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn resolve_daemon_url_prefers_explicit_then_manifest_then_default() {
        let dir = std::env::temp_dir().join(format!("hb-cli-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(
            resolve_daemon_url(None, &dir),
            format!("http://{DEFAULT_DAEMON_HOST}:{DEFAULT_DAEMON_PORT}")
        );

        std::fs::write(
            dir.join("daemon.json"),
            r#"{"host":"0.0.0.0","port":51234}"#,
        )
        .unwrap();
        assert_eq!(resolve_daemon_url(None, &dir), "http://127.0.0.1:51234");
        std::fs::write(dir.join("daemon.json"), r#"{"host":"::1","port":51235}"#).unwrap();
        assert_eq!(resolve_daemon_url(None, &dir), "http://[::1]:51235");
        assert_eq!(
            resolve_daemon_url(Some("http://10.0.0.9:4747/"), &dir),
            "http://10.0.0.9:4747"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn hub_client_parses_structured_api_errors_and_tails_sessions() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap();
                let req_txt = String::from_utf8_lossy(&buf[..n]);
                if req_txt.contains("/api/sessions/bad/stop") {
                    let body =
                        r#"{"code":"session_not_found","message":"Session 'bad' not found"}"#;
                    let resp = format!(
                        "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let body = r#"{"session_id":"s1","content":"hello tail","total_bytes":10,"truncated":false,"stripped_ansi":true}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let client = HubClient::with_base(format!("http://{addr}"), Some("tok-1")).unwrap();
        assert_eq!(client.base_url(), format!("http://{addr}"));
        let err = client.stop_session("bad").await.unwrap_err();
        assert!(
            err.contains("404") && err.contains("session_not_found") && err.contains("bad"),
            "got: {err}"
        );

        let tail = client.tail_session("s1", 4096, true).await.unwrap();
        assert_eq!(tail.content, "hello tail");
        assert!(tail.stripped_ansi);

        server.await.unwrap();
    }
}
