use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};

use super::api::Request;
use super::ids::ApiToken;
use super::sync::id;
use super::worst::{self, Rig};
use crate::table::Work;

const RENEWED_EVERY: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Ask {
    Commands,
    Page,
    Note,
    Export,
    Convert,
    Lookup,
    Login,
    Libraries,
    GiveUp,
}

impl Ask {
    fn work(self) -> Work {
        match self {
            Self::Commands | Self::GiveUp => Work::Commands,
            Self::Page => Work::Page,
            Self::Note => Work::Note,
            Self::Export => Work::Export,
            Self::Convert => Work::Convert,
            Self::Lookup => Work::Lookup,
            Self::Login => Work::Password,
            Self::Libraries => Work::List,
        }
    }
}

#[derive(Default)]
pub struct Wanted {
    now: AtomicUsize,
    most: AtomicUsize,
}

impl Wanted {
    fn begin(&self, bytes: usize) {
        let now = self.now.fetch_add(bytes, Ordering::Relaxed) + bytes;
        self.most.fetch_max(now, Ordering::Relaxed);
    }

    fn end(&self, bytes: usize) {
        self.now.fetch_sub(bytes, Ordering::Relaxed);
    }

    pub fn most(&self) -> usize {
        self.most.load(Ordering::Relaxed)
    }
}

#[derive(Default)]
pub struct Tally {
    pub answered: BTreeMap<Ask, usize>,
    pub busy: usize,
    pub gone: usize,
    pub longest: Duration,
}

pub struct Member {
    rig: Rig,
    username: String,
    signed_in: Instant,
    asks: &'static [Ask],
    next: usize,
    round: usize,
    notes: [String; 2],
    versions: Option<Vec<String>>,
    wanted: Arc<Wanted>,
    tally: Tally,
}

impl Member {
    pub fn new(rig: Rig, number: usize, asks: &'static [Ask], wanted: &Arc<Wanted>) -> Self {
        worst::fill(&rig);
        Self {
            rig,
            username: format!("member{number}"),
            signed_in: Instant::now(),
            asks,
            next: number,
            round: 0,
            notes: [id(), id()],
            versions: None,
            wanted: Arc::clone(wanted),
            tally: Tally::default(),
        }
    }

    fn request(&mut self, ask: Ask) -> Request {
        match ask {
            Ask::Commands | Ask::GiveUp => {
                self.round += 1;
                worst::rewrite(&self.rig, &self.notes, self.versions.as_deref(), self.round)
            }
            Ask::Page => self.rig.page(),
            Ask::Note => worst::filled_note(&self.rig),
            Ask::Export => worst::filled_export(&self.rig),
            Ask::Convert => worst::convert(&self.rig),
            Ask::Lookup => worst::lookup(&self.rig),
            Ask::Login => worst::login(&self.rig, &self.username),
            Ask::Libraries => worst::api(&self.rig, Method::GET, "/v1/libraries"),
        }
    }

    pub async fn ask_until(mut self, until: Instant, for_ever: Duration) -> Tally {
        let whole = until + for_ever;
        while Instant::now() < until
            || (self
                .asks
                .iter()
                .any(|ask| !self.tally.answered.contains_key(ask))
                && Instant::now() < whole)
        {
            if self.signed_in.elapsed() > RENEWED_EVERY {
                self.renew(for_ever).await;
            }
            let ask = self.asks[self.next % self.asks.len()];
            self.next += 1;
            self.wanted.begin(ask.work().reserve());
            self.ask(ask, for_ever).await;
            self.wanted.end(ask.work().reserve());
        }
        self.tally
    }

    async fn renew(&mut self, for_ever: Duration) {
        self.signed_in = Instant::now();
        let answered = loop {
            let login = worst::login(&self.rig, &self.username);
            let answered = login.within(for_ever).send().await;
            if answered.status != StatusCode::SERVICE_UNAVAILABLE {
                break answered;
            }
        };
        assert_eq!(answered.status, StatusCode::OK, "{answered:?}");
        let token = answered.json()["accessToken"].as_str().map(ApiToken::new);
        self.rig.session = token.expect("an access token");
    }

    async fn ask(&mut self, ask: Ask, for_ever: Duration) {
        let started = Instant::now();
        if ask == Ask::GiveUp {
            let patience = Duration::from_millis(20 * (self.next as u64 % 16));
            let left = self.request(ask).within(patience).try_send().await;
            self.tally.gone += usize::from(left.is_err());
            self.start_over();
            *self.tally.answered.entry(ask).or_insert(0) += 1;
            return;
        }
        let answered = self.request(ask).within(for_ever).send().await;
        self.tally.longest = self.tally.longest.max(started.elapsed());
        for translator in self.rig.translators.iter() {
            translator.forget();
        }
        if answered.status == StatusCode::SERVICE_UNAVAILABLE {
            assert!(answered.header("retry-after").is_some(), "{answered:?}");
            self.tally.busy += 1;
            return;
        }
        assert_eq!(answered.status, StatusCode::OK, "{ask:?}");
        *self.tally.answered.entry(ask).or_insert(0) += 1;
        if ask == Ask::Commands {
            let outcomes = answered.json()["outcomes"].clone();
            self.versions = outcomes
                .as_array()
                .expect("outcomes")
                .iter()
                .map(|outcome| outcome["version"].as_str().map(str::to_owned))
                .collect();
            assert!(self.versions.is_some(), "{outcomes}");
        }
    }

    fn start_over(&mut self) {
        self.notes = [id(), id()];
        self.versions = None;
    }
}
