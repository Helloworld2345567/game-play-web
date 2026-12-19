use anyhow::{Context, Result, ensure};
use axum::http::Uri;
use std::{env, net::SocketAddr, path::PathBuf};

#[derive(Clone)]
pub struct Limits {
    pub rooms: usize,
    pub total: usize,
    pub connections: usize,
    pub players: usize,
    pub spectators: usize,
    pub guest: usize,
}

pub struct Config {
    pub bind: SocketAddr,
    pub data: PathBuf,
    pub assets: PathBuf,
    pub origin: Option<String>,
    pub limits: Limits,
}

fn limit(name: &str, default: usize, min: usize, max: usize) -> Result<usize> {
    let n = env::var(name)
        .map_or(Ok(default), |s| s.parse())
        .with_context(|| name.to_owned())?;
    ensure!((min..=max).contains(&n), "{name} must be in {min}..={max}");
    Ok(n)
}

impl Config {
    pub fn read() -> Result<Self> {
        let origin = env::var("PUBLIC_ORIGIN").ok().filter(|s| !s.is_empty());
        if let Some(ref value) = origin {
            let uri: Uri = value.parse()?;
            ensure!(
                matches!(uri.scheme_str(), Some("http" | "https"))
                    && uri.authority().is_some_and(|a| !a.as_str().contains('@'))
                    && !value.ends_with('/')
                    && uri.path() == "/"
                    && uri.query().is_none(),
                "PUBLIC_ORIGIN must be an HTTP(S) origin without path or trailing slash"
            );
        }
        let connections = limit("MAX_CONNECTIONS_PER_ROOM", 16, 1, 256)?;
        Ok(Self {
            bind: env::var("BIND_ADDR")
                .unwrap_or_else(|_| "127.0.0.1:8080".into())
                .parse()?,
            data: env::var_os("DATA_DIR").map_or_else(|| "rust-server/data".into(), Into::into),
            assets: env::var_os("ASSET_DIR").map_or_else(|| "standalone-dist".into(), Into::into),
            origin,
            limits: Limits {
                rooms: limit("MAX_ROOMS", 10, 1, 100_000)?,
                total: limit("MAX_CONNECTIONS", 160, 1, 1_000_000)?,
                connections,
                players: limit("MAX_PLAYER_CONNECTIONS", 8, 1, 256)?,
                spectators: limit("MAX_SPECTATOR_CONNECTIONS", 8, 0, 256)?,
                guest: limit("MAX_CONNECTIONS_PER_GUEST", 4, 1, 256)?,
            },
        })
    }
}
