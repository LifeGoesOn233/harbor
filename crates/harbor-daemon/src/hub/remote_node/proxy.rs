use axum::Json;
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use harbor_protocol::ApiError;

use super::RemoteNodeClient;

const FORWARDED_RESPONSE_HEADERS: [HeaderName; 6] = [
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::ACCEPT_RANGES,
    header::CONTENT_RANGE,
    header::CACHE_CONTROL,
    header::CONTENT_DISPOSITION,
];

/// Transparently proxies a Hub data-plane HTTP request (`fs/*`, `git/*`) to a target remote Node
/// with zero intermediate JSON buffering, streaming request/response bodies and preserving status + headers.
pub async fn forward_to_node(
    client: &RemoteNodeClient,
    method: Method,
    node_path: &str,
    query_pairs: &[(&str, &str)],
    req_headers: &HeaderMap,
    body: Body,
) -> Response {
    let url = format!("{}{node_path}", client.endpoint);
    let req_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ApiError {
                    code: "invalid_method".into(),
                    message: e.to_string(),
                }),
            )
                .into_response();
        }
    };

    let mut builder = client
        .proxy_http()
        .request(req_method, url)
        .query(query_pairs);

    if let Some(token) = client.auth_token() {
        builder = builder.bearer_auth(token);
    }
    if let Some(ct) = req_headers.get(header::CONTENT_TYPE)
        && let Ok(val) = ct.to_str()
    {
        builder = builder.header(reqwest::header::CONTENT_TYPE, val);
    }
    if let Some(range) = req_headers.get(header::RANGE)
        && let Ok(val) = range.to_str()
    {
        builder = builder.header(reqwest::header::RANGE, val);
    }

    if matches!(method, Method::POST | Method::PUT | Method::PATCH) {
        let stream = body.into_data_stream();
        builder = builder.body(reqwest::Body::wrap_stream(stream));
    }

    let upstream = match builder.send().await {
        Ok(res) => res,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(ApiError {
                    code: "node_unreachable".into(),
                    message: format!("Remote node '{}' request failed: {err}", client.endpoint),
                }),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(upstream.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = Response::builder().status(status);
    for name in FORWARDED_RESPONSE_HEADERS {
        if let Some(val) = upstream.headers().get(name.as_str())
            && let Ok(hv) = HeaderValue::from_bytes(val.as_bytes())
        {
            out = out.header(name, hv);
        }
    }

    out.body(Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
