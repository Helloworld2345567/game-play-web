use crate::{auth::Guest, bad, now};
use anyhow::{Context, Result, ensure};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{fs::File, path::Path};

const RETENTION: i64 = 180 * 86_400_000;

pub struct Database {
    db: Mutex<Connection>,
    _owner: File,
}

impl Database {
    pub fn open(dir: &Path) -> Result<Self> {
        let owner = File::create(dir.join("server.lock"))?;
        owner.try_lock().context("data directory already in use")?;
        let db = Connection::open(dir.join("game.sqlite"))?;
        db.execute_batch(
            "
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS bests(
                board TEXT NOT NULL, guest TEXT NOT NULL, name TEXT NOT NULL,
                value INTEGER NOT NULL, achieved INTEGER NOT NULL,
                PRIMARY KEY(board,guest));
            CREATE INDEX IF NOT EXISTS top ON bests(board,value,achieved,guest);
            CREATE TABLE IF NOT EXISTS levels(
                guest TEXT NOT NULL, version TEXT NOT NULL, level TEXT NOT NULL,
                moves INTEGER NOT NULL, pushes INTEGER NOT NULL, achieved INTEGER NOT NULL,
                PRIMARY KEY(guest,version,level));",
        )?;
        Ok(Self {
            db: Mutex::new(db),
            _owner: owner,
        })
    }

    pub fn load(&self) -> Result<Vec<(String, String)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT id,state FROM rooms")?;
        Ok(stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn save(&self, id: &str, state: &str, create: bool) -> Result<()> {
        let sql = if create {
            "INSERT INTO rooms(id,state) VALUES(?1,?2)"
        } else {
            "UPDATE rooms SET state=?2 WHERE id=?1"
        };
        ensure!(
            self.db.lock().execute(sql, params![id, state])? == 1,
            "room disappeared"
        );
        Ok(())
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        self.db
            .lock()
            .execute("DELETE FROM rooms WHERE id=?", [id])?;
        Ok(())
    }

    pub fn prune(&self) -> Result<()> {
        let cutoff = now() - RETENTION;
        let db = self.db.lock();
        db.execute("DELETE FROM bests WHERE achieved<=?", [cutoff])?;
        db.execute("DELETE FROM levels WHERE achieved<=?", [cutoff])?;
        Ok(())
    }

    pub fn leaderboard(
        &self,
        guest: &Guest,
        game: &str,
        body: &Value,
        record: bool,
    ) -> Result<Value> {
        let invalid = || bad("leaderboard.invalid_request");
        let version = body["ruleVersion"].as_str().ok_or_else(invalid)?;
        let timed = game == "minesweeper";
        let preset = body["presetId"].as_str().unwrap_or("");
        let supported = match game {
            "minesweeper" => {
                version == "minesweeper.solo.v1" && matches!(preset, "small" | "medium" | "large")
            }
            "snake" => version == "snake.solo.20x20.v1",
            "stack-game" => version == "stack-game.solo.v1",
            "2048" => matches!(
                version,
                "2048.solo.4x4.v1" | "2048.solo.5x5.v1" | "2048.solo.6x6.v1"
            ),
            _ => false,
        };
        if !supported {
            return Err(invalid());
        }
        let board = if timed {
            format!("{version}/{preset}")
        } else {
            version.to_owned()
        };
        // One ascending index: time is positive and points are stored negated.
        let factor = if timed { 1 } else { -1 };
        let field = if timed { "elapsedMs" } else { "score" };
        let time = now();
        let db = self.db.lock();
        if record {
            let value = body[field].as_i64().ok_or_else(invalid)?;
            let max = match game {
                "snake" => 397,
                "minesweeper" => 86_400_000,
                _ => 1_000_000_000,
            };
            if !(1..=max).contains(&value) || (game == "2048" && value % 4 != 0) {
                return Err(invalid());
            }
            db.execute(
                "INSERT INTO bests(board,guest,name,value,achieved) VALUES(?,?,?,?,?)
                ON CONFLICT(board,guest) DO UPDATE SET name=excluded.name, value=excluded.value,
                achieved=excluded.achieved WHERE excluded.value<bests.value OR bests.achieved<=?",
                params![
                    board,
                    guest.id,
                    guest.name,
                    value * factor,
                    time,
                    time - RETENTION
                ],
            )?;
        }
        let best = db
            .query_row(
                "SELECT value FROM bests WHERE board=? AND guest=? AND achieved>?",
                params![board, guest.id, time - RETENTION],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(|v| v * factor);
        let mut stmt = db.prepare(
            "SELECT name,value FROM bests WHERE board=? AND achieved>?
            ORDER BY value,achieved,guest LIMIT 10",
        )?;
        let mut top = Vec::new();
        let mut rows = stmt.query(params![board, time - RETENTION])?;
        while let Some(row) = rows.next()? {
            top.push(json!({"rank":top.len()+1,"displayName":row.get::<_,String>(0)?,(field):row.get::<_,i64>(1)?*factor}));
        }
        Ok(if timed {
            json!({"ruleVersion":version,"presetId":preset,"personalBestMs":best,"top":top})
        } else {
            json!({"ruleVersion":version,"personalBestScore":best,"top":top})
        })
    }

    pub fn progress(&self, guest: &Guest, body: &Value, record: bool, sync: &str) -> Result<Value> {
        const VERSION: &str = "sokoban.microban-1-20.v1";
        let invalid = || bad("sokoban.progress.invalid_request");
        if body["ruleVersion"] != VERSION {
            return Err(invalid());
        }
        let time = now();
        let db = self.db.lock();
        if record {
            let moves = body["moves"].as_i64().ok_or_else(invalid)?;
            let pushes = body["pushes"].as_i64().ok_or_else(invalid)?;
            let level = body["levelId"].as_str().ok_or_else(invalid)?;
            if !(1..=20).any(|n| level == format!("microban-{n:03}"))
                || !(1..=1_000_000).contains(&moves)
                || !(0..=moves).contains(&pushes)
                || !body["syncId"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("v1."))
                    .is_some_and(|s| {
                        s.len() == 43
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    })
            {
                return Err(invalid());
            }
            if body["syncId"] != sync {
                return Err(crate::fail(409, "sokoban.progress.session_changed"));
            }
            db.execute("INSERT INTO levels(guest,version,level,moves,pushes,achieved) VALUES(?,?,?,?,?,?)
                ON CONFLICT(guest,version,level) DO UPDATE SET moves=excluded.moves,pushes=excluded.pushes,
                achieved=excluded.achieved WHERE excluded.moves<levels.moves OR levels.achieved<=?",
                params![guest.id,VERSION,level,moves,pushes,time,time-RETENTION])?;
        }
        let mut stmt=db.prepare("SELECT level,moves FROM levels WHERE guest=? AND version=? AND achieved>? ORDER BY level")?;
        let mut rows = stmt.query(params![guest.id, VERSION, time - RETENTION])?;
        let mut ids = Vec::new();
        let mut records = Vec::new();
        while let Some(row) = rows.next()? {
            let level = row.get::<_, String>(0)?;
            records.push(json!({"levelId":level,"bestMoves":row.get::<_,i64>(1)?}));
            ids.push(level);
        }
        Ok(json!({"ruleVersion":VERSION,"syncId":sync,"completedLevelIds":ids,"records":records}))
    }
}
