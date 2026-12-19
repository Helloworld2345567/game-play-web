mod auth;
mod config;
mod db;
mod engine;
mod rooms;
mod transport;

use anyhow::{Result, ensure};
use auth::{Guest, Rates, Sessions, SigningKey};
use axum::serve::ListenerExt;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use config::Config;
use db::Database;
use parking_lot::Mutex;
use rooms::Directory;
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::task::spawn_blocking;
use tower_http::services::{ServeDir, ServeFile};

struct Server {
    origin: Option<String>,
    db: Arc<Database>,
    rooms: Directory,
    sessions: Mutex<Sessions>,
    rates: Mutex<Rates>,
    key: SigningKey,
}
type App = Arc<Server>;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Debug)]
struct Boundary(u16, &'static str);
impl std::fmt::Display for Boundary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.1)
    }
}
impl std::error::Error for Boundary {}
fn fail(status: u16, code: &'static str) -> anyhow::Error {
    Boundary(status, code).into()
}
fn bad(code: &'static str) -> anyhow::Error {
    fail(400, code)
}
fn respond(err: anyhow::Error) -> Response {
    let (status, code) = if let Some(Boundary(status, code)) = err.downcast_ref::<Boundary>() {
        (*status, *code)
    } else {
        eprintln!("server operation failed: {err}");
        (500, "server.internal")
    };
    let mut response = (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"error":code})),
    )
        .into_response();
    if status == 429 {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
    }
    response
}

impl Server {
    fn trusted(&self, headers: &HeaderMap) -> Result<String> {
        let invalid = || fail(403, "request.bad_origin");
        let origin = match &self.origin {
            Some(s) => s.clone(),
            None => {
                let host = headers
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(invalid)?;
                format!("http://{host}")
            }
        };
        if headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) != Some(&origin) {
            return Err(invalid());
        }
        Ok(origin)
    }

    fn limit(&self, lane: &'static str, peer: SocketAddr, guest: Option<&Guest>) -> Result<()> {
        if self.rates.lock().allow(lane, &peer.ip().to_string(), guest) {
            return Ok(());
        }
        Err(fail(
            429,
            match lane {
                "session" => "session.rate_limited",
                "query" | "score" => "leaderboard.rate_limited",
                "progress" | "complete" => "sokoban.progress.rate_limited",
                "presence" => "presence.rate_limited",
                _ => "room.rate_limited",
            },
        ))
    }
}

async fn api(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(path): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    post_api(app, peer, &path, &headers, bytes)
        .await
        .unwrap_or_else(respond)
}

async fn post_api(
    app: App,
    peer: SocketAddr,
    path: &str,
    headers: &HeaderMap,
    bytes: Bytes,
) -> Result<Response> {
    let origin = app.trusted(headers)?;
    let old = app.key.read(headers);
    let mut parts = path.split('/');
    let route = (parts.next(), parts.next(), parts.next(), parts.next());
    let lane = match route {
        (Some("session"), None, ..) => "session",
        (Some("rooms"), None, ..) => "create",
        (Some("rooms"), Some(_), Some("sync" | "events"), None) => "read",
        (Some("rooms"), Some(_), Some("command"), None) => "command",
        (Some("rooms"), Some(_), Some("leave"), None) => "leave",
        (Some("stats"), None, ..) | (Some("presence"), Some("leave"), None, _) => "presence",
        (Some("sokoban"), Some("progress"), None, _) => "progress",
        (Some("sokoban"), Some("progress"), Some("record"), None) => "complete",
        (
            Some("snake" | "2048" | "minesweeper" | "stack-game"),
            Some("leaderboard"),
            Some("record"),
            None,
        ) => "score",
        (Some("snake" | "2048" | "minesweeper" | "stack-game"), Some("leaderboard"), None, _) => {
            "query"
        }
        _ => return Err(fail(404, "request.not_found")),
    };
    app.limit(lane, peer, old.as_ref())?;
    if !matches!(lane, "read" | "command" | "leave") && bytes.len() > 2048 {
        return Err(fail(413, "request.too_large"));
    }
    let invalid = match lane {
        "session" => "profile.invalid_display_name",
        "presence" => "presence.invalid_request",
        "progress" | "complete" => "sokoban.progress.invalid_request",
        "score" | "query" => "leaderboard.invalid_request",
        _ => "room.invalid_request",
    };
    let body: Value =
        if bytes.is_empty() && lane == "session" && !headers.contains_key(header::CONTENT_TYPE) {
            Value::Null
        } else {
            if !headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| {
                    s.split(';')
                        .next()
                        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
                })
            {
                return Err(fail(415, invalid));
            }
            if bytes.is_empty() && lane == "session" {
                Value::Null
            } else {
                let value: Value = serde_json::from_slice(&bytes).map_err(|_| bad(invalid))?;
                if !value.is_object() {
                    return Err(bad(invalid));
                }
                value
            }
        };
    if lane == "session" {
        let sessions = app.clone();
        let guest =
            spawn_blocking(move || sessions.sessions.lock().establish(old, &body)).await??;
        // The signed cookie is the only identity field returned to the browser.
        let cookie = app.key.cookie(&guest, origin.starts_with("https://"));
        return Ok((
            [(header::SET_COOKIE, cookie)],
            Json(json!({"ok":true,"displayName":guest.name})),
        )
            .into_response());
    }
    let guest = old.ok_or_else(|| fail(401, "session.required"))?;
    match route {
        (Some("rooms"), Some(id), Some(operation), None) => {
            transport::http(app, guest, id, operation, body).await
        }
        (Some("rooms"), None, ..) => {
            let id = spawn_blocking(move || app.rooms.create(&guest, &body)).await??;
            Ok((
                StatusCode::CREATED,
                Json(json!({"roomId":id,"joinUrl":format!("{origin}/r/{id}")})),
            )
                .into_response())
        }
        (Some("stats" | "presence"), ..) if lane == "presence" => {
            let leave = path == "presence/leave";
            let online = app.sessions.lock().presence(&guest, &body, leave)?;
            Ok(
                Json(json!({"onlineGuests":online,"activeRooms":app.rooms.active()}))
                    .into_response(),
            )
        }
        (Some(game), Some(kind), ..) => {
            let game = game.to_owned();
            let progress = kind == "progress";
            let record = matches!(lane, "score" | "complete");
            let output = spawn_blocking(move || {
                if !progress {
                    app.db.leaderboard(&guest, &game, &body, record)
                } else if game == "sokoban" {
                    app.db
                        .progress(&guest, &body, record, &app.key.sync_id(&guest))
                } else {
                    Err(fail(404, "request.not_found"))
                }
            })
            .await??;
            Ok(Json(output).into_response())
        }
        _ => Err(fail(404, "request.not_found")),
    }
}

fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        use std::io::{Read, Write};
        let mut address = Config::read()?.bind;
        if address.ip().is_unspecified() {
            address.set_ip("127.0.0.1".parse()?);
        }
        let timeout = Duration::from_secs(3);
        let mut s = std::net::TcpStream::connect_timeout(&address, timeout)?;
        s.set_read_timeout(Some(timeout))?;
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut status = [0; 12];
        s.read_exact(&mut status)?;
        ensure!(&status == b"HTTP/1.1 200", "health check failed");
        return Ok(());
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(4)
        .max_blocking_threads(8)
        .thread_stack_size(4 * 1024 * 1024)
        .build()?
        .block_on(serve())
}

async fn serve() -> Result<()> {
    let cfg = Config::read()?;
    let index = cfg.assets.join("index.html");
    ensure!(
        index.is_file(),
        "missing standalone assets; run npm run build:standalone"
    );
    std::fs::create_dir_all(&cfg.data)?;
    let db = Arc::new(Database::open(&cfg.data)?);
    db.prune()?;
    engine::call("name", json!({"guest":"ready"}))?;
    let secure = cfg.origin.as_ref().is_some_and(|s| s.starts_with("https:"));
    let app = Arc::new(Server {
        rooms: Directory::load(db.clone(), cfg.limits)?,
        db,
        origin: cfg.origin,
        sessions: Mutex::default(),
        rates: Mutex::default(),
        key: SigningKey::load(&cfg.data)?,
    });
    let mut security = HeaderMap::new();
    for line in include_str!("../../public/_headers").lines() {
        if let Some((key, value)) = line.trim().split_once(": ") {
            let key = HeaderName::from_bytes(key.as_bytes())?;
            if secure || key != header::STRICT_TRANSPORT_SECURITY {
                security.insert(key, HeaderValue::from_str(value)?);
            }
        }
    }
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/api/rooms/{id}/websocket", get(transport::upgrade))
        .route("/api/{*path}", post(api))
        .layer(DefaultBodyLimit::max(4096))
        .fallback_service(ServeDir::new(&cfg.assets).fallback(ServeFile::new(index)))
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let security = security.clone();
            async move {
                let api = req.uri().path().starts_with("/api/");
                let mut r = next.run(req).await;
                r.headers_mut().extend(security);
                if api {
                    r.headers_mut().insert(
                        header::CACHE_CONTROL,
                        HeaderValue::from_static("no-store, no-transform"),
                    );
                }
                r
            }
        }))
        .with_state(app.clone());
    tokio::spawn(async move {
        let mut next_prune = now() + 3_600_000;
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let app = app.clone();
            let prune = now() >= next_prune;
            if prune {
                next_prune = now() + 3_600_000;
            }
            let task = spawn_blocking(move || {
                app.sessions.lock().prune(now());
                if prune {
                    app.db.prune()?;
                }
                app.rooms.sweep()
            })
            .await;
            if !matches!(task, Ok(Ok(()))) {
                eprintln!("maintenance failed: {task:?}");
            }
        }
    });
    let listener = tokio::net::TcpListener::bind(cfg.bind).await?;
    println!("Listening on {}", listener.local_addr()?);
    axum::serve(
        listener.tap_io(|socket| {
            let _ = socket.set_nodelay(true);
        }),
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests;
