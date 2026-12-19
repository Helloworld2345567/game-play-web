use crate::{auth::Guest, config::Limits, db::Database, engine, fail, now};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use uuid::Uuid;

const GRACE: i64 = 60_000;
const EXTENDED: i64 = 42_000;
const LEGACY: i64 = 15_000;

#[derive(Clone, Serialize, Deserialize)]
struct Scope {
    guest: String,
    player: bool,
    last_http: i64,
    ttl: i64,
    checkpoint: i64,
    #[serde(skip)]
    socket: Option<(Uuid, watch::Sender<()>)>,
    #[serde(skip)]
    reader: Option<watch::Sender<()>>,
    // Share a single permit between the committed state, transaction candidate
    // and all transports belonging to this logical connection.
    #[serde(skip)]
    permit: Option<Arc<OwnedSemaphorePermit>>,
}

impl Scope {
    fn renew(&mut self, time: i64, ttl: i64) -> bool {
        let write =
            self.ttl != ttl || time - self.checkpoint >= if ttl == LEGACY { 5_000 } else { 10_000 };
        self.last_http = time;
        self.ttl = ttl;
        if write {
            self.checkpoint = time
        }
        write
    }

    fn reachable(&self, time: i64) -> bool {
        self.socket
            .as_ref()
            .is_some_and(|(_, sender)| sender.receiver_count() > 0)
            || self.last_http + self.ttl > time
    }

    fn has_socket(&self, id: Uuid) -> bool {
        self.socket
            .as_ref()
            .is_some_and(|(current, _)| *current == id)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct State {
    game: Arc<Value>,
    names: HashMap<String, String>,
    scopes: HashMap<String, Scope>,
    closed: HashMap<String, i64>,
    revision: u64,
    active: bool,
    vacant: Option<i64>,
}

impl State {
    fn seated(&self, guest: &str) -> bool {
        self.game["seats"]
            .as_object()
            .is_some_and(|seats| seats.values().any(|s| s["guestId"] == guest))
    }

    fn viewers(&self) -> HashSet<String> {
        self.scopes.values().map(|s| s.guest.clone()).collect()
    }

    fn prune(&mut self, time: i64) -> bool {
        let before = (self.scopes.len(), self.closed.len());
        self.closed.retain(|_, end| *end > time);
        self.scopes.retain(|_, s| s.reachable(time));
        before != (self.scopes.len(), self.closed.len())
    }

    fn expired(&self, time: i64) -> bool {
        self.game["expiresAt"]
            .as_i64()
            .is_none_or(|end| time >= end)
            || self.vacant.is_some_and(|start| time >= start + GRACE)
    }

    fn at_limit(&self, guest: &str, player: bool, limits: &Limits) -> bool {
        self.scopes.len() >= limits.connections
            || self.scopes.values().filter(|s| s.guest == guest).count() >= limits.guest
            || self.scopes.values().filter(|s| s.player == player).count()
                >= if player {
                    limits.players
                } else {
                    limits.spectators
                }
    }
}

#[derive(Deserialize)]
pub struct Projection {
    pub full: Value,
    delta: Option<Value>,
}

impl Projection {
    pub fn revision(&self) -> u64 {
        self.full["snapshotRevision"].as_u64().unwrap()
    }
    pub fn key(&self) -> &str {
        self.full["viewId"].as_str().unwrap()
    }

    pub fn encode(&self, delta: bool, base: Option<&str>) -> Value {
        if delta {
            if let Some(update) = &self.delta
                && base.is_some()
                && base == update["base"].as_str()
            {
                return update.clone();
            }
            self.full.clone()
        } else {
            let mut legacy = self.full.clone();
            legacy.as_object_mut().unwrap().remove("viewId");
            legacy
        }
    }
}

type Views = HashMap<String, Arc<Projection>>;

pub struct Subscription {
    guest: String,
    updates: watch::Receiver<Views>,
    cancelled: watch::Receiver<()>,
}

impl Subscription {
    pub fn current(&mut self) -> Option<Arc<Projection>> {
        self.updates.borrow_and_update().get(&self.guest).cloned()
    }

    pub async fn next(&mut self) -> Result<Arc<Projection>, &'static str> {
        tokio::select! {
            biased;
            _=self.cancelled.changed()=>Err(if self.updates.borrow().is_empty() {"room.expired"}else{"room.connection_required"}),
            res=self.updates.changed()=>{
                if res.is_err(){return Err("room.expired")}
                self.current().ok_or("room.expired")
            }
        }
    }
}

pub enum Action {
    Open {
        socket: Option<Uuid>,
        extended: bool,
    },
    Command {
        body: Value,
        socket: Option<Uuid>,
        delta: bool,
        base: Option<String>,
    },
    Leave(Option<Uuid>),
    Gone(Uuid),
    Sweep,
}

pub enum Reply {
    Message(Value),
    Read(Subscription),
}

pub fn error(code: &str) -> Value {
    json!({"v":1,"type":"error","code":code})
}
fn left() -> Value {
    json!({"v":1,"type":"left"})
}

struct Room {
    state: Mutex<Option<State>>,
    live: AtomicBool,
    updates: watch::Sender<Views>,
}

impl Room {
    fn new(state: State) -> Arc<Self> {
        Arc::new(Self {
            live: AtomicBool::new(state.active),
            state: Mutex::new(Some(state)),
            updates: watch::channel(Views::new()).0,
        })
    }

    fn project(&self, state: &State) -> Result<Views> {
        let viewers: HashMap<_, _> = state
            .viewers()
            .into_iter()
            .map(|id| (id, Uuid::new_v4().to_string()))
            .collect();
        let current = self.updates.borrow();
        let previous: HashMap<_, _> = current.iter().map(|(k, v)| (k, &v.full)).collect();
        let views = engine::call(
            "project",
            json!({"room":state.game,"revision":state.revision,
            "viewers":viewers,"previous":previous,"names":state.names}),
        )?;
        Ok(serde_json::from_value(views)?)
    }
}

pub struct Directory {
    rooms: Mutex<HashMap<String, Arc<Room>>>,
    db: Arc<Database>,
    limits: Limits,
    permits: Arc<Semaphore>,
}

impl Directory {
    pub fn load(db: Arc<Database>, limits: Limits) -> Result<Self> {
        let mut rooms = HashMap::new();
        let permits = Arc::new(Semaphore::new(limits.total));
        let time = now();
        for (id, body) in db.load()? {
            let mut state: State = serde_json::from_str(&body)?;
            ensure!(state.game["roomId"] == id, "room ID mismatch");
            state.game = Arc::new(engine::call("restore", json!({"room":state.game}))?);
            state.prune(time);
            // After a restart only unexpired HTTP leases survive. Re-admit
            // under the current limits without changing seats or receipts.
            let mut scopes: Vec<_> = std::mem::take(&mut state.scopes).into_iter().collect();
            scopes.sort_by_key(|(_, s)| (!s.player, std::cmp::Reverse(s.last_http)));
            for (cid, mut scope) in scopes {
                if state.at_limit(&scope.guest, scope.player, &limits) {
                    continue;
                }
                let Ok(permit) = permits.clone().try_acquire_owned() else {
                    break;
                };
                scope.permit = Some(Arc::new(permit));
                state.scopes.insert(cid, scope);
            }
            if !state.scopes.values().any(|s| s.player) && state.vacant.is_none() {
                state.vacant = Some(time);
            }
            if state.expired(time) {
                db.delete(&id)?;
                continue;
            }
            state.revision += 1;
            db.save(&id, &serde_json::to_string(&state)?, false)?;
            rooms.insert(id, Room::new(state));
        }
        Ok(Self {
            rooms: Mutex::new(rooms),
            db,
            limits,
            permits,
        })
    }

    pub fn active(&self) -> usize {
        self.rooms
            .lock()
            .values()
            .filter(|r| r.live.load(Ordering::Acquire))
            .count()
    }

    pub fn create(&self, guest: &Guest, body: &Value) -> Result<String> {
        let id = URL_SAFE_NO_PAD.encode(&Uuid::new_v4().as_bytes()[..12]);
        let time = now();
        let game = engine::call(
            "create",
            json!({"roomId":id,"guest":guest.id,"now":time,
            "gameType":body.get("gameType").unwrap_or(&json!("gomoku")),
            "ruleSetId":body.get("ruleSetId").unwrap_or(&json!("gomoku.freestyle15.v1"))}),
        )?;
        if game.is_null() {
            return Err(crate::bad("room.unsupported_game"));
        }
        let state = State {
            game: Arc::new(game),
            names: HashMap::from([(guest.id.clone(), guest.name.clone())]),
            scopes: HashMap::new(),
            closed: HashMap::new(),
            revision: 0,
            active: false,
            vacant: Some(time),
        };
        let mut rooms = self.rooms.lock();
        if rooms.len() >= self.limits.rooms {
            return Err(fail(409, "room.capacity_reached"));
        }
        self.db.save(&id, &serde_json::to_string(&state)?, true)?;
        rooms.insert(id.clone(), Room::new(state));
        Ok(id)
    }

    pub fn sweep(&self) -> Result<()> {
        let ids: Vec<_> = self.rooms.lock().keys().cloned().collect();
        for id in ids {
            self.event(
                &id,
                &Guest {
                    id: String::new(),
                    name: String::new(),
                },
                "",
                Action::Sweep,
            )?;
        }
        Ok(())
    }

    fn retire(&self, id: &str, room: &Room, slot: &mut Option<State>) -> Result<()> {
        self.db.delete(id)?;
        room.updates.send_replace(Views::new());
        *slot = None;
        self.rooms.lock().remove(id);
        Ok(())
    }

    // Runs in the bounded blocking pool. No async I/O, poll waits, or socket
    // writes are performed while holding the per-room lock. If a request is
    // cancelled mid-commit, this synchronous critical section still finishes.
    pub fn event(&self, id: &str, guest: &Guest, cid: &str, action: Action) -> Result<Reply> {
        let missing = || {
            Reply::Message(if matches!(action, Action::Leave(_)) {
                left()
            } else {
                error("room.expired")
            })
        };
        let Some(room) = self.rooms.lock().get(id).cloned() else {
            return Ok(missing());
        };
        let mut slot = room.state.lock();
        let Some(original) = slot.as_ref() else {
            return Ok(missing());
        };
        let time = now();
        if original.expired(time) {
            self.retire(id, &room, &mut slot)?;
            return Ok(missing());
        }
        if matches!(action, Action::Sweep)
            && original.closed.values().all(|end| *end > time)
            && original.scopes.values().all(|scope| scope.reachable(time))
        {
            return Ok(Reply::Message(Value::Null));
        }
        let mut next = original.clone();
        let mut dirty = next.prune(time);
        let mut broadcast = false;
        let mut private = false;
        let mut reader = None;
        let mut message = None;
        let mut wire = None;
        let mut explicit_player_leave = false;
        let fence = format!("{}:{cid}", guest.id);
        let existing = next.scopes.get(cid);
        let owned = existing.is_some_and(|s| s.guest == guest.id);
        if next.closed.contains_key(&fence) {
            return Ok(Reply::Message(if matches!(action, Action::Leave(_)) {
                left()
            } else {
                error("room.connection_required")
            }));
        }
        match action {
            Action::Open { socket, extended } => {
                if existing.is_some() && !owned {
                    return Ok(Reply::Message(error("room.connection_conflict")));
                }
                if existing.is_none() {
                    let join = engine::call(
                        "join",
                        json!({"room":next.game,"guest":guest.id,"now":time,"seed":Uuid::new_v4().to_string()}),
                    )?;
                    let player = join["ok"] == true;
                    if !player && join["code"] != "room.full" {
                        return Ok(Reply::Message(error(
                            join["code"].as_str().unwrap_or("room.rule_mismatch"),
                        )));
                    }
                    if next.at_limit(&guest.id, player, &self.limits) {
                        return Ok(Reply::Message(error("room.too_many_connections")));
                    }
                    let Ok(permit) = self.permits.clone().try_acquire_owned() else {
                        return Ok(Reply::Message(error("room.too_many_connections")));
                    };
                    if player {
                        broadcast = join["changed"] == true && join["broadcast"] != false;
                        next.game = Arc::new(join["room"].clone());
                    }
                    next.scopes.insert(
                        cid.into(),
                        Scope {
                            guest: guest.id.clone(),
                            player,
                            last_http: 0,
                            ttl: 0,
                            checkpoint: 0,
                            reader: None,
                            permit: Some(Arc::new(permit)),
                            socket: None,
                        },
                    );
                    dirty = true;
                }
                next.active = true;
                next.names.insert(guest.id.clone(), guest.name.clone());
                let scope = next.scopes.get_mut(cid).unwrap();
                let (sender, receiver) = watch::channel(());
                if let Some(socket) = socket {
                    scope.socket = Some((socket, sender));
                } else {
                    dirty |= scope.renew(time, if extended { EXTENDED } else { LEGACY });
                    scope.reader = Some(sender);
                }
                reader = Some(receiver);
            }
            Action::Command {
                body,
                socket,
                delta,
                base,
            } => {
                let mut rejection = |code: &str| {
                    let mut value = error(code);
                    if let Some(a) = body["actionId"].as_str() {
                        value["actionId"] = json!(a)
                    }
                    message = Some(value);
                };
                if !owned
                    || !existing.is_some_and(|scope| match socket {
                        Some(ws) => scope.has_socket(ws),
                        None => scope.last_http + scope.ttl > time,
                    })
                {
                    rejection("room.connection_required");
                } else if !existing.unwrap().player {
                    rejection("room.spectator_read_only");
                } else {
                    if socket.is_none() {
                        let scope = next.scopes.get_mut(cid).unwrap();
                        dirty |= scope.renew(time, scope.ttl);
                    }
                    let decision = engine::call(
                        "command",
                        json!({"room":next.game,"guest":guest.id,
                        "command":body,"connectionId":cid,"now":time,"seed":Uuid::new_v4().to_string()}),
                    )?;
                    if decision["changed"] == true {
                        next.game = Arc::new(decision["room"].clone());
                        dirty = true;
                        broadcast = decision["broadcast"] != false;
                        private = !broadcast;
                    }
                    if decision["ok"] == true {
                        wire = Some((delta, base))
                    } else {
                        rejection(
                            decision["code"]
                                .as_str()
                                .unwrap_or("protocol.invalid_message"),
                        )
                    }
                }
            }
            Action::Leave(socket) => {
                if let Some(ws) = socket
                    && !existing.is_some_and(|s| owned && s.has_socket(ws))
                {
                    return Ok(Reply::Message(error("room.connection_required")));
                }
                if owned {
                    explicit_player_leave = next.scopes.remove(cid).unwrap().player;
                }
                if next.closed.len() >= 64
                    && let Some((key, _)) = next.closed.iter().min_by_key(|(_, time)| **time)
                {
                    let key = key.clone();
                    next.closed.remove(&key);
                }
                next.closed.insert(fence, time + GRACE);
                dirty = true;
                message = Some(left());
            }
            Action::Gone(socket) => {
                if let Some(scope) = next.scopes.get_mut(cid)
                    && owned
                    && scope.has_socket(socket)
                {
                    scope.socket = None;
                    dirty = true;
                    next.prune(time);
                }
            }
            Action::Sweep => {}
        }
        if next.scopes.values().any(|s| s.player) {
            next.vacant = None;
        } else if explicit_player_leave {
            self.retire(id, &room, &mut slot)?;
            return Ok(Reply::Message(left()));
        } else if next.vacant.is_none() {
            let last = original
                .scopes
                .values()
                .filter(|s| s.player)
                .map(|s| {
                    if s.socket.is_some() {
                        time
                    } else {
                        s.last_http
                    }
                })
                .max()
                .unwrap_or(time);
            next.vacant = Some(last);
        }
        if next.expired(time) {
            self.retire(id, &room, &mut slot)?;
            return Ok(Reply::Message(error("room.expired")));
        }
        let viewers = next.viewers();
        let offline: Vec<_> = next
            .names
            .keys()
            .filter(|g| !viewers.contains(*g) && !next.seated(g))
            .cloned()
            .collect();
        for g in offline {
            next.names.remove(&g);
        }
        broadcast |= viewers != original.viewers() || next.names != original.names;
        if broadcast {
            next.revision += 1;
        }
        let refresh =
            broadcast || private || (room.updates.borrow().is_empty() && !viewers.is_empty());
        // Prepare candidate public projections privately. Only publish after
        // SQLite commits; a rule or storage error leaves the old state live.
        let views = if refresh {
            Some(room.project(&next)?)
        } else {
            None
        };
        if dirty || broadcast {
            self.db.save(id, &serde_json::to_string(&next)?, false)?;
        }
        room.live.store(next.active, Ordering::Release);
        *slot = Some(next);
        if let Some(views) = views {
            room.updates.send_if_modified(move |current| {
                *current = views;
                broadcast
            });
        }
        if let Some(cancelled) = reader {
            return Ok(Reply::Read(Subscription {
                guest: guest.id.clone(),
                updates: room.updates.subscribe(),
                cancelled,
            }));
        }
        let current = room.updates.borrow();
        if let Some(projection) = current.get(&guest.id) {
            if let Some((delta, base)) = wire {
                return Ok(Reply::Message(projection.encode(delta, base.as_deref())));
            }
            if let Some(ref mut rejection) = message
                && rejection["type"] == "error"
                && owned
            {
                rejection["snapshot"] = projection.full.clone();
            }
        }
        Ok(Reply::Message(message.unwrap_or(Value::Null)))
    }
}
