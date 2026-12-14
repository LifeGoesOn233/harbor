use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use harbor_protocol::ApiError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpNetwork {
    V4 { network: u32, mask: u32, prefix: u8 },
    V6 { network: u128, mask: u128, prefix: u8 },
}

fn ipv4_mask(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

fn ipv6_mask(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        other => other,
    }
}

impl IpNetwork {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("empty IP/CIDR entry".to_string());
        }
        let (addr_str, prefix_opt) = match trimmed.split_once('/') {
            Some((a, p)) => (a.trim(), Some(p.trim())),
            None => (trimmed, None),
        };
        let ip: IpAddr = addr_str
            .parse()
            .map_err(|_| format!("invalid IP address '{addr_str}' in '{trimmed}'"))?;
        match ip {
            IpAddr::V4(v4) => {
                let prefix = match prefix_opt {
                    Some(p) => p.parse::<u8>().map_err(|_| {
                        format!("invalid IPv4 prefix length '{p}' in '{trimmed}'")
                    })?,
                    None => 32,
                };
                if prefix > 32 {
                    return Err(format!(
                        "IPv4 prefix length {prefix} out of range (0..=32) in '{trimmed}'"
                    ));
                }
                let mask = ipv4_mask(prefix);
                let network = u32::from(v4) & mask;
                Ok(Self::V4 {
                    network,
                    mask,
                    prefix,
                })
            }
            IpAddr::V6(v6) => {
                let prefix = match prefix_opt {
                    Some(p) => p.parse::<u8>().map_err(|_| {
                        format!("invalid IPv6 prefix length '{p}' in '{trimmed}'")
                    })?,
                    None => 128,
                };
                if prefix > 128 {
                    return Err(format!(
                        "IPv6 prefix length {prefix} out of range (0..=128) in '{trimmed}'"
                    ));
                }
                let mask = ipv6_mask(prefix);
                let network = u128::from(v6) & mask;
                Ok(Self::V6 {
                    network,
                    mask,
                    prefix,
                })
            }
        }
    }

    fn contains_raw(&self, ip: IpAddr) -> bool {
        match (*self, ip) {
            (Self::V4 { network, mask, .. }, IpAddr::V4(v4)) => (u32::from(v4) & mask) == network,
            (Self::V6 { network, mask, .. }, IpAddr::V6(v6)) => (u128::from(v6) & mask) == network,
            _ => false,
        }
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        if self.contains_raw(ip) {
            return true;
        }
        let normalized = normalize_ip(ip);
        normalized != ip && self.contains_raw(normalized)
    }
}

impl fmt::Display for IpNetwork {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::V4 {
                network, prefix, ..
            } => write!(f, "{}/{prefix}", Ipv4Addr::from(network)),
            Self::V6 {
                network, prefix, ..
            } => write!(f, "{}/{prefix}", Ipv6Addr::from(network)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IpAllowlist {
    networks: Vec<IpNetwork>,
}

impl IpAllowlist {
    pub fn parse(entries: &[String]) -> Result<Option<Self>, String> {
        let mut networks = Vec::new();
        for entry in entries {
            for token in entry.split(',') {
                let trimmed = token.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let parsed = IpNetwork::parse(trimmed)?;
                if !networks.contains(&parsed) {
                    networks.push(parsed);
                }
            }
        }
        if networks.is_empty() {
            Ok(None)
        } else {
            Ok(Some(Self { networks }))
        }
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        self.networks.iter().any(|net| net.contains(ip))
    }
}

impl fmt::Display for IpAllowlist {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (idx, net) in self.networks.iter().enumerate() {
            if idx > 0 {
                f.write_str(", ")?;
            }
            write!(f, "{net}")?;
        }
        Ok(())
    }
}

pub async fn enforce_client_ip_middleware(
    State(allowlist): State<Arc<IpAllowlist>>,
    req: Request,
    next: Next,
) -> Response {
    let allowed = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|ConnectInfo(addr)| allowlist.contains(addr.ip()));
    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            Json(ApiError {
                code: "client_ip_forbidden".into(),
                message: "Client IP is not permitted".into(),
            }),
        )
            .into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::body::Body;
    use axum::routing::get;
    use tower::ServiceExt;

    #[test]
    fn parses_ips_and_cidrs_and_matches_tailscale_and_loopback() {
        let list = IpAllowlist::parse(&[
            "127.0.0.1/8, ::1".to_string(),
            "100.64.0.0/10".to_string(),
            "192.168.1.42".to_string(),
        ])
        .unwrap()
        .unwrap();

        assert!(list.contains("127.0.0.1".parse().unwrap()));
        assert!(list.contains("127.0.1.9".parse().unwrap()));
        assert!(list.contains("::1".parse().unwrap()));
        assert!(list.contains("::ffff:127.0.0.1".parse().unwrap()));
        assert!(list.contains("100.99.220.76".parse().unwrap()));
        assert!(list.contains("100.115.16.112".parse().unwrap()));
        assert!(list.contains("::ffff:100.99.220.76".parse().unwrap()));
        assert!(list.contains("192.168.1.42".parse().unwrap()));

        assert!(!list.contains("100.63.255.255".parse().unwrap()));
        assert!(!list.contains("100.128.0.1".parse().unwrap()));
        assert!(!list.contains("192.168.1.43".parse().unwrap()));
        assert!(!list.contains("10.0.0.1".parse().unwrap()));
        assert!(!list.contains("fe80::1".parse().unwrap()));
    }

    #[test]
    fn returns_none_for_empty_entries_and_rejects_malformed_specs() {
        assert_eq!(IpAllowlist::parse(&[]).unwrap(), None);
        assert_eq!(IpAllowlist::parse(&[" , ".to_string()]).unwrap(), None);

        for bad in [
            "not-an-ip",
            "127.0.0.1/33",
            "::1/129",
            "100.64.0.0/abc",
            "100.64.0.0/",
        ] {
            assert!(
                IpAllowlist::parse(&[bad.to_string()]).is_err(),
                "expected '{bad}' to be rejected"
            );
        }
    }

    #[tokio::test]
    async fn middleware_allows_matching_peer_and_rejects_non_matching_peer() {
        let allowlist = Arc::new(
            IpAllowlist::parse(&["127.0.0.1/8,100.64.0.0/10".to_string()])
                .unwrap()
                .unwrap(),
        );
        let app = Router::new().route("/api/health", get(|| async { "ok" })).layer(
            axum::middleware::from_fn_with_state(allowlist, enforce_client_ip_middleware),
        );

        let mut allowed_req = Request::builder()
            .uri("/api/health")
            .body(Body::empty())
            .unwrap();
        allowed_req
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([100, 99, 220, 76], 54321))));
        let res = app.clone().oneshot(allowed_req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let mut denied_req = Request::builder()
            .uri("/api/health")
            .body(Body::empty())
            .unwrap();
        denied_req
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([192, 168, 1, 99], 54321))));
        let res = app.clone().oneshot(denied_req).await.unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // Fail closed when ConnectInfo is absent.
        let no_peer_req = Request::builder()
            .uri("/api/health")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(no_peer_req).await.unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }
}
