use crate::{
    App,
    auth::Guest,
    bad, fail, respond,
    rooms::{Action, Reply, Subscription, error},
};
use anyhow::Result;
use axum::{
    Json,
    extract::{
        ConnectInfo, Path, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response, Sse, sse::Event},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{convert::Infallible, net::SocketAddr, time::Duration};
use tokio::{
    task::spawn_blocking,
    time::{Instant, sleep_until, timeout},
};
use uuid::Uuid;

fn identifier(id: &str, max: usize) -> bool {
    (16..=max).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

#[derive(Clone)]
struct Connection {
    app: App,
    guest: Guest,
    id: String,
    cid: String,
    delta: bool,
}

impl Connection {
    async fn event(&self, action: Action) -> Result<Reply> {
        let link = self.clone();
        spawn_blocking(move || {
            link.app
                .rooms
                .event(&link.id, &link.guest, &link.cid, action)
        })
        .await?
    }
}

pub async fn http(app: App, guest: Guest, id: &str, op: &str, body: Value) -> Result<Response> {
    if !identifier(id, 16) {
        return Err(bad("room.invalid_request"));
    }
    let cid = body["connectionId"].as_str().unwrap_or_default();
    let wait = body["waitMs"].as_u64().unwrap_or_default();
    let since = body["sinceSnapshotRevision"].as_u64();
    let base = body["base"].as_str();
    if body["v"] != 1
        || !identifier(cid, 64)
        || (body.get("waitMs").is_some() && !(1..=18_000).contains(&wait))
        || (body.get("base").is_some() && base.is_none_or(|s| s.len() > 64))
        || (body.get("sinceSnapshotRevision").is_some()
            && since.is_none_or(|s| s > 9_007_199_254_740_991))
    {
        return Ok(Json(error("protocol.invalid_message")).into_response());
    }
    let delta = body["delta"] == 1;
    let link = Connection {
        app,
        guest,
        id: id.to_owned(),
        cid: cid.to_owned(),
        delta,
    };
    let action = match op {
        "command" => Action::Command {
            body: body["command"].clone(),
            socket: None,
            delta,
            base: base.map(str::to_owned),
        },
        "leave" => Action::Leave(None),
        _ => Action::Open {
            socket: None,
            extended: op == "events" || wait > 0 || delta,
        },
    };
    let result = link.event(action).await?;
    let mut response = match result {
        Reply::Message(value) if op == "events" => events(None, Some(value), String::new(), false),
        Reply::Message(value) => Json(value).into_response(),
        Reply::Read(mut sub) => {
            let Some(view) = sub.current() else {
                return Ok(Json(error("room.expired")).into_response());
            };
            let rev = view.revision();
            let base = base.filter(|_| since == Some(rev) || since == rev.checked_sub(1));
            let same = since == Some(rev)
                && (body.get("delta").is_none() || (delta && base == Some(view.key())));
            let first = (!same).then(|| view.encode(delta, base));
            if op == "events" {
                return Ok(events(Some(sub), first, view.key().to_owned(), delta));
            }
            let mut revision = rev;
            let mut held = 0;
            let message = if same && wait > 0 {
                let start = Instant::now();
                let update = timeout(Duration::from_millis(wait), sub.next()).await;
                held = start.elapsed().as_millis();
                match update {
                    Ok(Ok(next)) => {
                        revision = next.revision();
                        Some(next.encode(delta, base))
                    }
                    Ok(Err(code)) => Some(error(code)),
                    Err(_) => None,
                }
            } else {
                first
            };
            let mut r = message.map_or_else(
                || StatusCode::NO_CONTENT.into_response(),
                |m| Json(m).into_response(),
            );
            r.headers_mut()
                .insert("x-snapshot-revision", revision.into());
            r.headers_mut()
                .insert("x-room-wait-ms", (held as u64).into());
            r
        }
    };
    if op == "sync" && wait > 0 {
        response.headers_mut().insert("x-room-poll", "1".parse()?);
    }
    Ok(response)
}

fn frame(value: Value) -> Result<Event, Infallible> {
    Ok(Event::default().data(value.to_string()))
}

fn events(
    sub: Option<Subscription>,
    first: Option<Value>,
    mut base: String,
    delta: bool,
) -> Response {
    let stream = async_stream::stream! {
        let end=Instant::now()+Duration::from_secs(24);
        yield frame(first.unwrap_or_else(||json!({"type":"heartbeat"})));
        if let Some(mut sub)=sub {
            loop {
                tokio::select! {
                    biased;
                    _=sleep_until(end)=>{yield frame(json!({"type":"renew"}));break},
                    next=sub.next()=>match next {
                        Ok(view)=>{
                            let value=view.encode(delta,Some(&base));
                            base=view.key().to_owned();
                            yield frame(value);
                        }
                        Err(code)=>{yield frame(error(code));break}
                    },
                    _=tokio::time::sleep(Duration::from_secs(6))=>yield frame(json!({"type":"heartbeat"})),
                }
            }
        }
    };
    ([("X-Accel-Buffering", "no")], Sse::new(stream)).into_response()
}

#[derive(Deserialize)]
pub struct UpgradeParams {
    #[serde(rename = "connectionId")]
    cid: String,
    delta: Option<String>,
}

pub async fn upgrade(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<UpgradeParams>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let setup = || -> Result<Connection> {
        app.trusted(&headers)?;
        let guest = app
            .key
            .read(&headers)
            .ok_or_else(|| fail(401, "session.required"))?;
        app.limit("ws", peer, Some(&guest))?;
        if !identifier(&id, 16) || !identifier(&q.cid, 64) {
            return Err(bad("room.invalid_request"));
        }
        Ok(Connection {
            app,
            guest,
            id,
            cid: q.cid,
            delta: q.delta.as_deref() == Some("1"),
        })
    };
    let link = match setup() {
        Ok(value) => value,
        Err(err) => return respond(err),
    };
    ws.max_message_size(4096)
        .max_frame_size(4096)
        .on_upgrade(move |mut socket| async move {
            let generation = Uuid::new_v4();
            let _ = link.run(&mut socket, peer, generation).await;
            if link.event(Action::Gone(generation)).await.is_err() {
                eprintln!("socket cleanup failed");
            }
        })
}

async fn send(socket: &mut WebSocket, data: String) -> Result<()> {
    timeout(
        Duration::from_secs(5),
        socket.send(Message::Text(data.into())),
    )
    .await??;
    Ok(())
}

impl Connection {
    async fn run(&self, socket: &mut WebSocket, peer: SocketAddr, generation: Uuid) -> Result<()> {
        let mut sub = match self
            .event(Action::Open {
                socket: Some(generation),
                extended: true,
            })
            .await?
        {
            Reply::Read(s) => s,
            Reply::Message(m) => return send(socket, m.to_string()).await,
        };
        let Some(first) = sub.current() else {
            return send(socket, error("room.expired").to_string()).await;
        };
        let mut revision = first.revision();
        let mut base = first.key().to_owned();
        send(socket, first.encode(self.delta, None).to_string()).await?;
        let idle = Duration::from_secs(90);
        let mut deadline = Instant::now() + idle;
        loop {
            tokio::select! {
                _=sleep_until(deadline)=>break,
                update=sub.next()=>match update {
                    Ok(view)=>{
                        if view.revision()<=revision {continue}
                        let value=view.encode(self.delta,Some(&base));
                        revision=view.revision();
                        base=view.key().to_owned();
                        send(socket,value.to_string()).await?;
                    }
                    Err(code)=>return send(socket,error(code).to_string()).await,
                },
                incoming=socket.recv()=>{
                    let Some(Ok(frame))=incoming else {break};
                    deadline=Instant::now()+idle;
                    let text=match frame {
                        Message::Text(data)=>data,
                        Message::Close(_)=>break,
                        Message::Binary(_)=>return send(socket,error("protocol.invalid_message").to_string()).await,
                        _=>continue,
                    };
                    if text=="ping" {send(socket,"pong".into()).await?;continue}
                    let cmd:Value=serde_json::from_str(&text).unwrap_or_default();
                    let leave=cmd["type"]=="leave" && cmd["v"]==1;
                    let action=if leave {Action::Leave(Some(generation))} else {
                        if self.app.limit("command",peer,Some(&self.guest)).is_err() {
                            let mut msg=error("protocol.rate_limited");
                            if cmd["actionId"].is_string(){msg["actionId"]=cmd["actionId"].clone();}
                            send(socket,msg.to_string()).await?;
                            continue
                        }
                        Action::Command{body:cmd,socket:Some(generation),delta:self.delta,base:Some(base.clone())}
                    };
                    if let Reply::Message(value)=self.event(action).await? {
                        let snapshot=if value["type"]=="error"{&value["snapshot"]}else{&value};
                        if let Some(r)=snapshot["snapshotRevision"].as_u64(){
                            revision=r;
                            if let Some(k)=snapshot["viewId"].as_str(){base=k.to_owned();}
                        }
                        send(socket,value.to_string()).await?;
                    }
                    if leave {break}
                }
            }
        }
        Ok(())
    }
}
