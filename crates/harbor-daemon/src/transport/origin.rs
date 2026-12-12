use axum::Json;
use axum::extract::Request;
use axum::http::{Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use harbor_protocol::ApiError;
use tower_http::cors::{AllowOrigin, CorsLayer};

pub fn parse_extra_allowed_origins() -> Vec<String> {
    std::env::var("HARBOR_ALLOWED_ORIGINS")
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn is_loopback_origin(origin: &str) -> bool {
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    let Some(authority) = rest else {
        return false;
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.chars().any(char::is_whitespace)
    {
        return false;
    }
    if let Some(after) = authority.strip_prefix("[::1]") {
        return after.is_empty()
            || after
                .strip_prefix(':')
                .is_some_and(|p| p.parse::<u16>().is_ok_and(|port| port > 0));
    }
    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    let host_ok = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost");
    if !host_ok {
        return false;
    }
    port_opt.is_none_or(|p| p.parse::<u16>().is_ok_and(|port| port > 0))
}

pub fn is_allowed_hub_origin(origin: &str, extra_allowed: &[String]) -> bool {
    is_loopback_origin(origin)
        || origin == "null"
        || origin == "file://"
        || origin == "file:///"
        || extra_allowed
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(origin))
}

pub fn is_allowed_node_origin(origin: &str, extra_allowed: &[String]) -> bool {
    extra_allowed
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(origin))
}

pub fn hub_cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            let extra = parse_extra_allowed_origins();
            origin
                .to_str()
                .is_ok_and(|value| is_allowed_hub_origin(value, &extra))
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            header::ACCEPT,
            header::RANGE,
        ])
        .expose_headers([
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
            header::CONTENT_LENGTH,
        ])
}

pub async fn enforce_hub_origin_middleware(req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        let extra = parse_extra_allowed_origins();
        let allowed = origin
            .to_str()
            .is_ok_and(|value| is_allowed_hub_origin(value, &extra));
        if !allowed {
            return (
                StatusCode::FORBIDDEN,
                Json(ApiError {
                    code: "origin_forbidden".into(),
                    message: "Request origin is not permitted".into(),
                }),
            )
                .into_response();
        }
    }
    next.run(req).await
}

pub async fn enforce_node_origin_middleware(req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        let extra = parse_extra_allowed_origins();
        let allowed = origin
            .to_str()
            .is_ok_and(|value| is_allowed_node_origin(value, &extra));
        if !allowed {
            return (
                StatusCode::FORBIDDEN,
                Json(ApiError {
                    code: "origin_forbidden".into(),
                    message: "Request origin is not permitted".into(),
                }),
            )
                .into_response();
        }
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_loopback_and_rejects_spoofed_origins() {
        assert!(is_loopback_origin("http://127.0.0.1:5173"));
        assert!(is_loopback_origin("https://localhost:4747"));
        assert!(is_loopback_origin("http://localhost"));
        assert!(is_loopback_origin("http://[::1]:5173"));
        assert!(is_loopback_origin("http://[::1]"));

        assert!(!is_loopback_origin("http://127.0.0.1.evil.com"));
        assert!(!is_loopback_origin("http://localhost.evil.com:5173"));
        assert!(!is_loopback_origin("https://evil.example"));
        assert!(!is_loopback_origin("http://127.0.0.1:0"));
        assert!(!is_loopback_origin("http://127.0.0.1:5173/path"));
        assert!(!is_loopback_origin("http://user@127.0.0.1:5173"));
    }

    #[test]
    fn hub_and_node_origin_policies_match_expected_boundaries() {
        let extra = vec!["https://harbor.internal:8443".to_string()];

        assert!(is_allowed_hub_origin("http://127.0.0.1:5173", &[]));
        assert!(is_allowed_hub_origin("null", &[]));
        assert!(is_allowed_hub_origin("file://", &[]));
        assert!(is_allowed_hub_origin(
            "https://harbor.internal:8443",
            &extra
        ));
        assert!(!is_allowed_hub_origin("https://evil.example", &extra));
        assert!(!is_allowed_hub_origin(
            "http://127.0.0.1.evil.example",
            &extra
        ));

        assert!(!is_allowed_node_origin("https://evil.example", &extra));
        assert!(!is_allowed_node_origin("http://127.0.0.1:5173", &extra));
        assert!(is_allowed_node_origin(
            "https://harbor.internal:8443",
            &extra
        ));
    }
}
