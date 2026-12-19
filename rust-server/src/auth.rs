use crate::{bad, engine, now};
use anyhow::{Result, ensure};
use axum::http::HeaderMap;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{collections::HashMap, env, fs, io::Write, path::Path};
use uuid::Uuid;

#[derive(Clone, Debug)]
pub struct Guest {
    pub id: String,
    pub name: String,
}

pub struct SigningKey(Vec<u8>);

impl SigningKey {
    pub fn load(dir: &Path) -> Result<Self> {
        let file = dir.join("session.key");
        let key = if let Ok(s) = env::var("SESSION_SECRET") {
            s.into_bytes()
        } else if file.exists() {
            fs::read(&file)?
        } else {
            let mut options = fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let bytes = format!("{}{}", Uuid::new_v4(), Uuid::new_v4()).into_bytes();
            let mut out = options.open(&file)?;
            out.write_all(&bytes)?;
            out.sync_all()?;
            bytes
        };
        ensure!(key.len() >= 32, "SESSION_SECRET must be at least 32 bytes");
        Ok(Self(key))
    }

    fn mac(&self, value: &str) -> Hmac<Sha256> {
        let mut mac = Hmac::new_from_slice(&self.0).expect("HMAC accepts this key length");
        mac.update(value.as_bytes());
        mac
    }

    fn sign(&self, value: &str) -> String {
        B64.encode(self.mac(value).finalize().into_bytes())
    }

    pub fn sync_id(&self, guest: &Guest) -> String {
        format!(
            "v1.{}",
            self.sign(&format!("sokoban-progress-sync:v1:{}", guest.id))
        )
    }

    pub fn cookie(&self, guest: &Guest, secure: bool) -> String {
        let value = format!(
            "v2.{}",
            B64.encode(json!([guest.id, guest.name]).to_string())
        );
        format!(
            "ym_session={value}.{}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax{}",
            self.sign(&value),
            if secure { "; Secure" } else { "" }
        )
    }

    pub fn read(&self, headers: &HeaderMap) -> Option<Guest> {
        let cookie = headers
            .get("cookie")?
            .to_str()
            .ok()?
            .split(';')
            .find_map(|part| part.trim().strip_prefix("ym_session="))?;
        let (value, sig) = cookie.rsplit_once('.')?;
        self.mac(value).verify_slice(&B64.decode(sig).ok()?).ok()?;
        let (id, name): (String, String) =
            serde_json::from_slice(&B64.decode(value.strip_prefix("v2.")?).ok()?).ok()?;
        Some(Guest { id, name })
    }
}

#[derive(Default)]
pub struct Sessions {
    claims: HashMap<String, (i64, Guest)>,
    pages: HashMap<(String, String), (u64, i64)>,
}

impl Sessions {
    pub fn prune(&mut self, time: i64) {
        self.claims.retain(|_, (end, _)| *end > time);
        self.pages.retain(|_, (_, end)| *end + 300_000 > time);
    }

    pub fn establish(&mut self, old: Option<Guest>, body: &Value) -> Result<Guest> {
        let time = now();
        self.prune(time);
        let bootstrap = body.get("bootstrapId");
        let key = if let Some(value) = bootstrap {
            Some(
                value
                    .as_str()
                    .filter(|id| uuid(id))
                    .ok_or_else(|| bad("profile.invalid_display_name"))?,
            )
        } else {
            None
        };
        let mut guest = old.clone().unwrap_or_else(|| Guest {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
        });
        let mut input = json!({"guest":guest.id});
        if let Some(name) = body.get("displayName") {
            input["name"] = name.clone();
        } else if !body.is_null() {
            return Err(bad("profile.invalid_display_name"));
        }
        let normalized = engine::call("name", input)?;
        let name = normalized
            .as_str()
            .ok_or_else(|| bad("profile.invalid_display_name"))?;
        if old.is_some() && (key.is_some() || body.is_null()) {
            return Ok(guest);
        }
        guest.name = name.to_owned();
        if let Some(key) = key {
            if let Some((_, claim)) = self.claims.get(key) {
                return Ok(claim.clone());
            }
            if self.claims.len() < 256 {
                self.claims
                    .insert(key.into(), (time + 60_000, guest.clone()));
            }
        }
        Ok(guest)
    }

    pub fn presence(&mut self, guest: &Guest, body: &Value, leave: bool) -> Result<usize> {
        let time = now();
        self.prune(time);
        let id = body["presenceId"]
            .as_str()
            .filter(|id| uuid(id))
            .ok_or_else(|| bad("presence.invalid_request"))?;
        let seq = body["clientSeq"]
            .as_u64()
            .filter(|s| (1..=9_007_199_254_740_991).contains(s))
            .ok_or_else(|| bad("presence.invalid_request"))?;
        let key = (guest.id.clone(), id.to_owned());
        let page = self.pages.get(&key);
        let mut active = 0;
        let mut recent = 0;
        for ((g, _), (_, end)) in &self.pages {
            if *g == guest.id {
                recent += 1;
                if *end > time {
                    active += 1;
                }
            }
        }
        if page.is_none_or(|(s, _)| seq > *s)
            && (page.is_some() || recent < 64)
            && (leave || active < 8 || page.is_some_and(|(_, end)| *end > time))
        {
            self.pages
                .insert(key, (seq, if leave { time } else { time + 45_000 }));
        }
        Ok(self
            .pages
            .iter()
            .filter(|(_, (_, end))| *end > time)
            .map(|((id, _), _)| id)
            .collect::<std::collections::HashSet<_>>()
            .len())
    }
}

fn uuid(s: &str) -> bool {
    s.len() == 36 && Uuid::try_parse(s).is_ok()
}

// Separate IP and signed Guest quotas. Never trust forwarded headers in LAN mode.
#[derive(Default)]
pub struct Rates(HashMap<(&'static str, String), (f64, i64)>);

impl Rates {
    pub fn allow(&mut self, lane: &'static str, address: &str, guest: Option<&Guest>) -> bool {
        let (burst, per_ip, seconds) = match lane {
            "create" => (5., 12., 60.),
            "read" => (60., 600., 2.5),
            "command" => (20., 320., 2.),
            "session" => (20., 120., 60.),
            "ws" => (30., 240., 60.),
            "leave" => (20., 240., 60.),
            "score" | "complete" => (10., 160., 60.),
            _ => (60., 960., 60.),
        };
        let time = now();
        if self.0.len() >= 8192 {
            self.0.retain(|_, (_, t)| time - *t < 60_000);
        }
        let mut debits = Vec::new();
        for (id, cap) in [
            (Some(address), per_ip),
            (guest.map(|g| g.id.as_str()), burst),
        ] {
            let Some(id) = id else { continue };
            let key = (lane, id.to_owned());
            if self.0.len() + debits.len() >= 8192 && !self.0.contains_key(&key) {
                return false;
            }
            let (tokens, t) = self.0.get(&key).copied().unwrap_or((cap, time));
            let tokens = (tokens + (time - t).max(0) as f64 * cap / (1000. * seconds)).min(cap);
            if tokens < 1. {
                return false;
            }
            debits.push((key, (tokens - 1., time)));
        }
        self.0.extend(debits);
        true
    }
}
