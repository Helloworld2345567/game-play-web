use super::*;
use config::Limits;
use rooms::{Action, Reply, Subscription};
use std::{fs, path::PathBuf};
use uuid::Uuid;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("ym-test-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn open(&self, limits: Limits) -> Directory {
        Directory::load(Arc::new(Database::open(&self.0).unwrap()), limits).unwrap()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn limits() -> Limits {
    Limits {
        rooms: 2,
        total: 6,
        connections: 4,
        players: 3,
        spectators: 1,
        guest: 2,
    }
}
fn guest(name: &str) -> Guest {
    Guest {
        id: Uuid::new_v4().to_string(),
        name: name.to_string(),
    }
}
fn read(reply: Reply) -> Subscription {
    match reply {
        Reply::Read(s) => s,
        Reply::Message(value) => panic!("expected subscription, got {value}"),
    }
}
fn message(reply: Reply) -> Value {
    match reply {
        Reply::Message(value) => value,
        _ => panic!("expected message"),
    }
}
fn open() -> Action {
    Action::Open {
        socket: None,
        extended: true,
    }
}
fn command(body: Value) -> Action {
    Action::Command {
        body,
        socket: None,
        delta: true,
        base: None,
    }
}
fn ready(id: &str) -> Action {
    command(
        json!({"v":1,"type":"game_action","gameType":"minesweeper","ruleSetId":"minesweeper.race.9x9x10.v1",
        "clientSeq":1,"actionId":id,"expectedRevision":1,"baseRevision":1,"payload":{"type":"ready"}}),
    )
}
fn mines() -> Value {
    json!({"gameType":"minesweeper","ruleSetId":"minesweeper.race.9x9x10.v1"})
}

#[test]
fn capacity_across_rooms_and_channels() -> Result<()> {
    let dir = Temp::new();
    let d = dir.open(Limits {
        total: 2,
        ..limits()
    });
    let a = guest("甲");
    let b = guest("乙");
    let id = d.create(&a, &json!({}))?;
    let other = d.create(&a, &json!({}))?;
    assert_eq!(
        d.create(&b, &json!({})).unwrap_err().to_string(),
        "room.capacity_reached"
    );
    assert_eq!(d.active(), 0);
    let http = read(d.event(&id, &a, "first", open())?);
    let _socket = read(d.event(
        &id,
        &a,
        "first",
        Action::Open {
            socket: Some(Uuid::new_v4()),
            extended: true,
        },
    )?);
    let _second = read(d.event(&id, &b, "second", open())?);
    assert_eq!(d.active(), 1);
    assert_eq!(
        message(d.event(&other, &b, "third", open())?)["code"],
        "room.too_many_connections"
    );
    assert_eq!(
        message(d.event(&id, &b, "first", open())?)["code"],
        "room.connection_conflict"
    );
    assert_eq!(
        message(d.event(&id, &a, "first", Action::Leave(None))?)["type"],
        "left"
    );
    assert_eq!(
        message(d.event(&id, &a, "first", open())?)["code"],
        "room.connection_required"
    );
    let _third = read(d.event(&other, &b, "third", open())?);
    assert_eq!(d.active(), 2);
    drop(http);
    d.event(&id, &b, "second", Action::Leave(None))?;
    assert_eq!(d.active(), 1);
    assert!(d.create(&b, &json!({})).is_ok());
    Ok(())
}

#[tokio::test]
async fn replacement_and_socket_generation_fence_stale_events() -> Result<()> {
    let dir = Temp::new();
    let d = dir.open(limits());
    let a = guest("甲");
    let id = d.create(&a, &json!({}))?;
    let mut old = read(d.event(&id, &a, "a", open())?);
    let mut new = read(d.event(&id, &a, "a", open())?);
    assert!(matches!(old.next().await, Err("room.connection_required")));
    let socket = |key| Action::Open {
        socket: Some(key),
        extended: true,
    };
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let mut ws1 = read(d.event(&id, &a, "a", socket(first))?);
    let mut ws2 = read(d.event(&id, &a, "a", socket(second))?);
    assert!(matches!(ws1.next().await, Err("room.connection_required")));
    d.event(&id, &a, "a", Action::Gone(first))?;
    assert_eq!(
        message(d.event(&id, &a, "a", Action::Leave(Some(first)))?)["code"],
        "room.connection_required"
    );
    let _b = read(d.event(&id, &guest("乙"), "b", open())?);
    assert_eq!(new.next().await.unwrap().full["revision"], 1);
    assert_eq!(ws2.next().await.unwrap().full["revision"], 1);
    Ok(())
}

#[test]
fn concurrent_mines_receipts_are_private_and_survive_restart() -> Result<()> {
    let dir = Temp::new();
    let d = dir.open(limits());
    let (a, b, c) = (guest("甲"), guest("乙"), guest("观众"));
    let id = d.create(&a, &mines())?;
    let mut first = read(d.event(&id, &a, "a", open())?);
    let mut second = read(d.event(&id, &b, "b", open())?);
    let mut spectator = read(d.event(&id, &c, "c", open())?);
    assert_eq!(
        message(d.event(&id, &guest("丙"), "d", open())?)["code"],
        "room.too_many_connections"
    );
    assert_eq!(
        message(d.event(&id, &c, "c", ready("watch"))?)["code"],
        "room.spectator_read_only"
    );
    let before = first.current().unwrap();
    std::thread::scope(|scope| {
        let t1 = scope.spawn(|| d.event(&id, &a, "a", ready("a-ready")).unwrap());
        let t2 = scope.spawn(|| d.event(&id, &b, "b", ready("b-ready")).unwrap());
        for reply in [t1.join().unwrap(), t2.join().unwrap()] {
            assert_eq!(message(reply)["type"], "snapshot")
        }
    });
    let after = first.current().unwrap();
    assert_eq!(after.full["revision"], 3);
    assert_eq!(after.encode(true, Some(before.key()))["type"], "snapshot");
    assert_eq!(after.full["actionReceipts"][0]["actionId"], "a-ready");
    assert_eq!(
        second.current().unwrap().full["actionReceipts"][0]["actionId"],
        "b-ready"
    );
    let public = spectator.current().unwrap();
    assert_eq!(public.full["selfSeat"], Value::Null);
    for secret in [
        "actionReceipts",
        "a-ready",
        "b-ready",
        "privateFlags",
        "guestId",
        "seed",
    ] {
        assert!(!public.full.to_string().contains(secret));
    }
    drop(d);
    let restored = dir.open(limits());
    let replay = message(restored.event(&id, &a, "a", ready("a-ready"))?);
    assert_eq!(replay["revision"], 3);
    assert_eq!(replay["actionReceipts"].as_array().unwrap().len(), 1);
    assert_ne!(replay["viewId"], after.key());
    Ok(())
}

#[test]
fn deltas_only_match_same_viewer_and_adjacent_revision() -> Result<()> {
    let dir = Temp::new();
    let d = dir.open(limits());
    let (a, b) = (guest("one"), guest("two"));
    let id = d.create(&a, &json!({}))?;
    let mut first = read(d.event(&id, &a, "a", open())?);
    let mut second = read(d.event(&id, &b, "b", open())?);
    let a1 = first.current().unwrap();
    let b1 = second.current().unwrap();
    let action =
        || command(json!({"v":1,"type":"prepare_role","expectedRevision":1,"roleId":"black"}));
    let response = message(d.event(&id, &a, "a", action())?);
    assert_eq!(response["revision"], 2);
    let a2 = first.current().unwrap();
    assert_eq!(a2.encode(true, Some(a1.key()))["type"], "delta");
    assert_eq!(a2.encode(true, Some(b1.key()))["type"], "snapshot");
    assert!(a2.encode(false, None).get("viewId").is_none());
    assert_eq!(message(d.event(&id, &a, "a", action())?)["type"], "error");
    assert_eq!(first.current().unwrap().full["revision"], 2);
    Ok(())
}

#[test]
fn failed_storage_write_never_publishes_or_consumes_capacity() -> Result<()> {
    let dir = Temp::new();
    let d = dir.open(Limits {
        total: 2,
        ..limits()
    });
    let (a, b) = (guest("one"), guest("two"));
    let id = d.create(&a, &json!({}))?;
    let mut sub = read(d.event(&id, &a, "a", open())?);
    let before = sub.current().unwrap();
    let db = rusqlite::Connection::open(dir.0.join("game.sqlite"))?;
    db.execute_batch(
        "CREATE TRIGGER fail_update BEFORE UPDATE ON rooms BEGIN SELECT RAISE(FAIL,'test'); END;",
    )?;
    assert!(d.event(&id, &b, "b", open()).is_err());
    assert_eq!(sub.current().unwrap().key(), before.key());
    db.execute_batch("DROP TRIGGER fail_update")?;
    let _ = read(d.event(&id, &b, "b", open())?);
    assert_eq!(sub.current().unwrap().full["revision"], 1);
    Ok(())
}

#[test]
fn signed_sessions_and_personal_records_are_stable() -> Result<()> {
    let dir = Temp::new();
    let key = SigningKey::load(&dir.0)?;
    let mut sessions = Sessions::default();
    let bootstrap = json!({"displayName":"  李  四 ","bootstrapId":Uuid::new_v4().to_string()});
    let a = sessions.establish(None, &bootstrap)?;
    assert_eq!(a.name, "李 四");
    assert_eq!(a.id, sessions.establish(None, &bootstrap)?.id);
    let cookie = key.cookie(&a, true);
    assert!(cookie.ends_with("; Secure"));
    let mut headers = HeaderMap::new();
    headers.insert("cookie", cookie.parse()?);
    assert_eq!(SigningKey::load(&dir.0)?.read(&headers).unwrap().id, a.id);
    headers.insert("cookie", cookie.replace("v2.", "v2.x").parse()?);
    assert!(key.read(&headers).is_none());
    let db = Database::open(&dir.0)?;
    assert!(Database::open(&dir.0).is_err());
    let b = guest("乙");
    for (who, score) in [(&a, 12), (&a, 8), (&b, 20)] {
        db.leaderboard(
            who,
            "2048",
            &json!({"ruleVersion":"2048.solo.4x4.v1","score":score}),
            true,
        )?;
    }
    let top = db.leaderboard(
        &a,
        "2048",
        &json!({"ruleVersion":"2048.solo.4x4.v1"}),
        false,
    )?;
    assert_eq!(top["personalBestScore"], 12);
    assert_eq!(top["top"][0]["displayName"], "乙");
    let progress = json!({"ruleVersion":"sokoban.microban-1-20.v1","levelId":"microban-001","moves":10,"pushes":2,"syncId":key.sync_id(&a)});
    assert!(db.progress(&b, &progress, true, &key.sync_id(&b)).is_err());
    assert_eq!(
        db.progress(&a, &progress, true, &key.sync_id(&a))?["records"][0]["bestMoves"],
        10
    );
    Ok(())
}

fn server(dir: &Temp) -> Result<App> {
    let db = Arc::new(Database::open(&dir.0)?);
    Ok(Arc::new(Server {
        origin: None,
        rooms: Directory::load(db.clone(), limits())?,
        db,
        sessions: Mutex::default(),
        rates: Mutex::default(),
        key: SigningKey::load(&dir.0)?,
    }))
}

async fn json_body(r: Response) -> Result<Value> {
    let bytes = axum::body::to_bytes(r.into_body(), 128 * 1024).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[tokio::test]
async fn polls_release_the_lock_and_resync_unknown_versions() -> Result<()> {
    let dir = Temp::new();
    let app = server(&dir)?;
    let (a, b) = (guest("甲"), guest("乙"));
    let id = app.rooms.create(&a, &json!({}))?;
    let cid = Uuid::new_v4().to_string();
    let sync = |body| transport::http(app.clone(), a.clone(), &id, "sync", body);
    let first = json_body(sync(json!({"v":1,"connectionId":cid,"delta":1})).await?).await?;
    let mut request = json!({"v":1,"connectionId":cid,"delta":1,"base":first["viewId"],
        "sinceSnapshotRevision":first["snapshotRevision"],"waitMs":5});
    let heartbeat = sync(request.clone()).await?;
    assert_eq!(heartbeat.status(), StatusCode::NO_CONTENT);
    assert_eq!(heartbeat.headers()["x-room-poll"], "1");
    assert!(heartbeat.headers().contains_key("x-room-wait-ms"));
    request["delta"] = json!(99);
    assert_eq!(
        json_body(sync(request.clone()).await?).await?["type"],
        "snapshot"
    );
    request["delta"] = json!(1);
    request["waitMs"] = json!(18_000);
    let poll = sync(request);
    let other = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        transport::http(
            app.clone(),
            b,
            &id,
            "sync",
            json!({"v":1,"connectionId":Uuid::new_v4().to_string()}),
        )
        .await
    };
    let (poll, other) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::try_join!(poll, other)
    })
    .await??;
    assert_eq!(json_body(other).await?["selfSeat"], "seat-b");
    let update = json_body(poll).await?;
    assert_eq!(update["revision"], 1);
    assert_eq!(
        update["snapshotRevision"],
        first["snapshotRevision"].as_u64().unwrap() + 1
    );
    Ok(())
}

#[test]
fn quotas_do_not_mix_actions_reads_or_guests_behind_nat() {
    let mut rates = Rates::default();
    let (a, b) = (guest("one"), guest("two"));
    for _ in 0..5 {
        assert!(rates.allow("create", "127.0.0.1", Some(&a)))
    }
    assert!(!rates.allow("create", "127.0.0.1", Some(&a)));
    for key in ["read", "command", "leave"] {
        assert!(rates.allow(key, "127.0.0.1", Some(&a)))
    }
    assert!(rates.allow("create", "127.0.0.1", Some(&b)));
}

#[test]
fn presence_deduplicates_and_late_heartbeats_cannot_reopen_pages() -> Result<()> {
    let mut sessions = Sessions::default();
    let a = guest("one");
    let (x, y) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
    for (id, seq, leave, online) in [
        (&x, 1, false, 1),
        (&y, 1, false, 1),
        (&x, 3, true, 1),
        (&y, 2, true, 0),
        (&x, 2, false, 0),
    ] {
        assert_eq!(
            sessions.presence(&a, &json!({"presenceId":id,"clientSeq":seq}), leave)?,
            online
        );
    }
    Ok(())
}

#[tokio::test]
async fn same_origin_lan_identity_and_room_invitation() -> Result<()> {
    let dir = Temp::new();
    let app = server(&dir)?;
    let peer = "127.0.0.1:12345".parse()?;
    let mut headers = HeaderMap::new();
    headers.insert("host", "192.168.0.12:8080".parse()?);
    headers.insert("origin", "http://example.invalid".parse()?);
    assert!(app.trusted(&headers).is_err());
    headers.insert("origin", "http://192.168.0.12:8080".parse()?);
    let r = post_api(app.clone(), peer, "session", &headers, Bytes::new()).await?;
    let cookie = r.headers()["set-cookie"].to_str()?;
    assert!(cookie.contains("HttpOnly"));
    assert!(!cookie.contains("; Secure"));
    headers.insert("cookie", cookie.split(';').next().unwrap().parse()?);
    headers.insert("content-type", "application/json".parse()?);
    let r = post_api(app, peer, "rooms", &headers, Bytes::from_static(b"{}")).await?;
    assert_eq!(r.status(), StatusCode::CREATED);
    let body = json_body(r).await?;
    assert_eq!(
        body["joinUrl"],
        format!(
            "http://192.168.0.12:8080/r/{}",
            body["roomId"].as_str().unwrap()
        )
    );
    Ok(())
}
